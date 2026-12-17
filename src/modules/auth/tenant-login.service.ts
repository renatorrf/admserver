import argon2 from 'argon2';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db/pool';
import { conflict, forbidden, unauthorized } from '../../shared/errors/app-error';
import type { AuthContext, AuthUserRecord } from './auth.types';
import { PgAuthRepository } from './auth.repository';
import type { TokenService } from './token-service';
import { lockCredentials } from './account-credentials';

type Candidate = {
  id: string; empresaId: string; codigoAcesso: string; nomeFantasia: string;
  perfil: 'GERENTE' | 'PORTARIA'; senhaHash: string; senhaVersao: number;
};

// Memberships retain their own role and scope; credentials belong to the shared account.
export class TenantLoginService {
  constructor(private readonly pool: Pool, private readonly tokens: TokenService, private readonly expires: number) {}

  private async memberships(auth: AuthContext, db: Pool | PoolClient) {
    const result = await db.query<{ id: string; empresaId: string; nomeFantasia: string; codigoAcesso: string; perfil: AuthContext['perfil'] }>(
      `WITH eligible AS NOT MATERIALIZED (
         SELECT u.id,u.empresa_id,u.perfil,u.conta_gestor_id,u.conta_equipe_id,u.conta_motorista_id,u.conta_funcionario_id,
           e.nome_fantasia,e.codigo_acesso FROM admtaxi.usuarios u
         JOIN admtaxi.empresas e ON e.id=u.empresa_id AND e.ativo WHERE u.ativo
         AND (u.perfil <> 'FUNCIONARIO' OR EXISTS (SELECT 1 FROM admtaxi.funcionarios f WHERE f.usuario_id=u.id AND f.empresa_id=e.id AND f.ativo))
         AND (u.perfil <> 'PRESTADOR' OR EXISTS (SELECT 1 FROM admtaxi.motorista_vinculos_ativos m WHERE m.usuario_id=u.id AND m.empresa_id=e.id))
       )
       SELECT t.id,t.empresa_id AS "empresaId",t.nome_fantasia AS "nomeFantasia",t.codigo_acesso AS "codigoAcesso",t.perfil
       FROM eligible s JOIN eligible t ON (t.id=s.id
         OR (s.perfil='GESTOR' AND t.perfil='GESTOR' AND s.conta_gestor_id=t.conta_gestor_id)
         OR (s.perfil='FUNCIONARIO' AND t.perfil='FUNCIONARIO' AND s.conta_funcionario_id=t.conta_funcionario_id)
         OR (s.perfil='PRESTADOR' AND t.perfil='PRESTADOR' AND s.conta_motorista_id=t.conta_motorista_id)
         OR (s.perfil IN ('GERENTE','PORTARIA') AND t.perfil IN ('GERENTE','PORTARIA') AND s.conta_equipe_id=t.conta_equipe_id))
       WHERE s.id=$1 AND s.empresa_id=$2 AND s.perfil=$3 ORDER BY t.nome_fantasia,t.empresa_id`,
      [auth.usuarioId, auth.empresaId, auth.perfil]);
    return result.rows;
  }

  async myCompanies(auth: AuthContext) {
    return (await this.memberships(auth, this.pool)).map(({ empresaId, codigoAcesso, nomeFantasia }) => ({ empresaId, codigoAcesso, nomeFantasia }));
  }

  async switchCompany(auth: AuthContext, input: { empresaId: string; refreshToken: string }) {
    const proof = this.tokens.verifyRefresh(input.refreshToken);
    if (proof.usuarioId !== auth.usuarioId || proof.empresaId !== auth.empresaId || proof.perfil !== auth.perfil) throw forbidden();
    return withTransaction(this.pool, async client => {
      await lockCredentials(client, auth.usuarioId, auth.empresaId);
      const repository = new PgAuthRepository(this.pool);
      const source = await repository.findById(auth, client);
      if (!source?.ativo || !source.empresaAtiva || source.deveAlterarSenha || source.senhaVersao !== auth.senhaVersao) throw unauthorized();
      const target = (await this.memberships(auth, client)).find(member => member.empresaId === input.empresaId);
      if (!target || target.id === auth.usuarioId) throw forbidden('Empresa indisponível para troca.');
      const user = await repository.findById({ usuarioId: target.id, empresaId: target.empresaId, perfil: target.perfil }, client);
      if (!user?.ativo || !user.empresaAtiva || user.perfil !== target.perfil) throw forbidden();
      const old = await client.query(`UPDATE admtaxi.refresh_tokens SET revogado_em=CURRENT_TIMESTAMP
        WHERE usuario_id=$1 AND empresa_id=$2 AND token_hash=$3 AND revogado_em IS NULL AND expira_em>CURRENT_TIMESTAMP`,
      [auth.usuarioId, auth.empresaId, this.tokens.hash(input.refreshToken)]);
      if (!old.rowCount) throw conflict('A sessão mudou. Tente novamente.');
      await client.query('UPDATE admtaxi.usuarios SET ultimo_acesso_em=CURRENT_TIMESTAMP WHERE id=$1 AND empresa_id=$2', [user.usuarioId, user.empresaId]);
      return this.issueSession(client, user);
    });
  }

  async identify(input: { email: string; senha: string }) {
    const candidates = await this.pool.query<Candidate>(
      `SELECT u.id,u.empresa_id AS "empresaId",u.perfil,u.senha_hash AS "senhaHash",u.senha_versao AS "senhaVersao",
         e.codigo_acesso::text AS "codigoAcesso",e.nome_fantasia AS "nomeFantasia"
       FROM admtaxi.usuarios_autenticacao u JOIN admtaxi.empresas e ON e.id=u.empresa_id
       WHERE u.email=$1 AND u.perfil IN ('GERENTE','PORTARIA') AND u.ativo AND e.ativo
       ORDER BY e.nome_fantasia,e.id LIMIT 21`, [input.email]);
    if (candidates.rows.length > 20) throw unauthorized('E-mail ou senha invalidos. Utilize o acesso por empresa.');
    const matches: Candidate[] = [];
    for (const row of candidates.rows) if (await argon2.verify(row.senhaHash, input.senha)) matches.push(row);
    if (!matches.length) throw unauthorized('E-mail ou senha invalidos.');
    return {
      perfilSelecao: 'EMPRESA' as const,
      selecaoToken: this.tokens.issueTenantSelection(input.email, matches.map(row => ({ sub: row.id, versao: row.senhaVersao, perfil: row.perfil }))),
      empresas: matches.map(({ empresaId, codigoAcesso, nomeFantasia }) => ({ empresaId, codigoAcesso, nomeFantasia })),
    };
  }

  async select(input: { selecaoToken: string; empresaId: string }) {
    const selection = this.tokens.verifyTenantSelection(input.selecaoToken);
    const repository = new PgAuthRepository(this.pool);
    const session = await withTransaction(this.pool, async client => {
      const member = await client.query<{ id: string }>(
        `SELECT id FROM admtaxi.usuarios WHERE id=ANY($1::uuid[]) AND empresa_id=$2`,
        [selection.usuarios.map(user => user.sub), input.empresaId]);
      const selected = selection.usuarios.find(user => user.sub === member.rows[0]?.id);
      if (!selected) throw unauthorized('Vinculo indisponivel. Entre novamente.');
      await lockCredentials(client, selected.sub, input.empresaId);
      await client.query('SELECT id FROM admtaxi.usuarios WHERE id=$1 FOR UPDATE', [selected.sub]);
      const user = await repository.findById({ usuarioId: selected.sub, empresaId: input.empresaId, perfil: selected.perfil }, client);
      if (!user?.ativo || !user.empresaAtiva || user.perfil !== selected.perfil || user.senhaVersao !== selected.versao
        || user.email.toLowerCase() !== selection.email.toLowerCase()) throw unauthorized('Acesso alterado. Entre novamente.');
      return this.issueSession(client, user);
    });
    await repository.updateLastAccess(session.usuario);
    return session;
  }

  private async issueSession(client: PoolClient, user: AuthUserRecord) {
    const issued = this.tokens.issueTokens(user);
    await client.query('INSERT INTO admtaxi.refresh_tokens(id,empresa_id,usuario_id,token_hash,expira_em) VALUES($1,$2,$3,$4,$5)',
      [issued.refreshRecord.id, user.empresaId, user.usuarioId, issued.refreshRecord.tokenHash, issued.refreshRecord.expiraEm]);
    return { accessToken: issued.accessToken, refreshToken: issued.refreshToken, tokenTipo: 'Bearer', expiraEmSegundos: this.expires,
      usuario: { usuarioId: user.usuarioId, empresaId: user.empresaId, nome: user.nome, email: user.email, perfil: user.perfil,
        ...(user.contaMotoristaId ? { contaMotoristaId: user.contaMotoristaId } : {}), deveAlterarSenha: user.deveAlterarSenha } };
  }
}
