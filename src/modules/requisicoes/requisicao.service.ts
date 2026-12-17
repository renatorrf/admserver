import { withTransaction, type Database, type QueryExecutor } from '../../db/pool';
import { passengerPhone } from './passenger-phone';
import { conflict, forbidden, invalidReference, notFound } from '../../shared/errors/app-error';
import type { AuthContext } from '../auth/auth.types';
import type { AuditMetadata } from '../auditoria/audit.types';
import type { CorridaAuditWriter, CorridaService } from '../corridas/corrida.service';
import { commandHash } from '../corridas/itinerary.repository';
import { centerAllowed, OperationalScopeService } from '../escopo/operational-scope.service';
import { conferenceData, parcelRideInput, passengerKey, requisicaoSchema, toRideInput, type RequisitionInput, type RequisitionRow } from './requisicao.schemas';
import type { TravelEmails } from './travel-emails';
import { resolveGuests } from './guest-passengers';
import type { RequisitionRealtimePublisher } from '../../realtime/realtime-bus';
import type { RequisitionRideSummary } from './requisicao.schemas';
import type { WhatsAppDelivery } from './whatsapp-delivery';

const parcelCenterLabel = `(SELECT cc.codigo || ' · ' || cc.nome FROM admtaxi.centros_custo cc
  WHERE cc.empresa_id=r.empresa_id AND cc.id=(r.dados->'encomenda'->>'centroCustoId')::uuid) AS "encomendaCentroCusto"`;

export class RequisitionService {
  constructor(private readonly database: Database, private readonly audit: CorridaAuditWriter,
    private readonly rides: CorridaService, private readonly emails: TravelEmails,
    private readonly realtime?: RequisitionRealtimePublisher,
    private readonly whatsapp?: WhatsAppDelivery) {}
  async myPassenger(auth: AuthContext, db: QueryExecutor = this.database) {
    if (auth.perfil!=='GESTOR' && auth.perfil!=='GERENTE') throw forbidden();
    const scope = await new OperationalScopeService(this.database).resolve(auth,db);
    const row = (await db.query<{nome:string; telefone:string|null; funcionario:null|{
      id:string; centroCustoId:string; ativo:boolean; nome:string; matricula:string; telefone:string|null;
    }}>(`SELECT u.nome,u.telefone,CASE WHEN f.id IS NOT NULL THEN json_build_object(
      'id',f.id,'nome',f.nome,'matricula',f.matricula,'telefone',f.telefone,'centroCustoId',f.centro_custo_id,
      'ativo',COALESCE(f.ativo AND c.ativo AND s.ativo AND NOT f.avulso,FALSE),'setorNome',s.nome,
      'enderecoPadrao',f.endereco_padrao,'latitudePadrao',f.latitude_padrao,'longitudePadrao',f.longitude_padrao) END AS funcionario
      FROM admtaxi.usuarios u LEFT JOIN admtaxi.funcionarios f ON f.empresa_id=u.empresa_id AND f.usuario_id=u.id
      LEFT JOIN admtaxi.centros_custo c ON c.empresa_id=f.empresa_id AND c.id=f.centro_custo_id
      LEFT JOIN admtaxi.setores s ON s.empresa_id=c.empresa_id AND s.id=c.setor_id
      WHERE u.empresa_id=$1 AND u.id=$2 AND u.ativo AND u.perfil=$3`,[auth.empresaId,auth.usuarioId,auth.perfil])).rows[0];
    if (!row) throw forbidden();
    if (row.funcionario && (!row.funcionario.ativo || !centerAllowed(scope,row.funcionario.centroCustoId)))
      throw forbidden('Seu cadastro de transporte está inativo ou fora do seu escopo. Procure o gestor da unidade.');
    return {...row,telefone:passengerPhone(row.telefone)};
  }
  async list(auth: AuthContext, offset = 0): Promise<RequisitionRow[]> {
    this.authorize(auth);
    const result = await this.database.query<RequisitionRow>(`SELECT r.*,u.nome AS solicitante,${parcelCenterLabel},
      (SELECT c.status FROM admtaxi.corridas c WHERE c.empresa_id=r.empresa_id AND c.id=r.corrida_id) AS "corridaStatus",
      (SELECT json_agg(json_build_object('id',f.id,'nome',f.nome)) FROM admtaxi.funcionarios f WHERE f.empresa_id=r.empresa_id
        AND f.id::text IN (SELECT p->>'funcionarioId' FROM jsonb_array_elements(r.dados->'participantes') p)) AS funcionarios
      FROM admtaxi.requisicoes_viagem r
      JOIN admtaxi.usuarios u ON u.empresa_id=r.empresa_id AND u.id=r.solicitante_id
      WHERE r.empresa_id=$1 AND ($2::uuid IS NULL OR r.solicitante_id=$2)
      ORDER BY r.criada_em DESC,r.id LIMIT 50 OFFSET $3`, [auth.empresaId,auth.perfil==='GERENTE' ? auth.usuarioId : null,offset]);
    await this.addRideSummaries(auth, result.rows, this.database);
    return result.rows;
  }
  async get(auth: AuthContext, id: string, client: QueryExecutor = this.database, lock = false): Promise<RequisitionRow> {
    this.authorize(auth);
    const result = await client.query<RequisitionRow>(`SELECT r.*,${parcelCenterLabel},
      (SELECT c.status FROM admtaxi.corridas c WHERE c.empresa_id=r.empresa_id AND c.id=r.corrida_id) AS "corridaStatus",
      (SELECT json_agg(json_build_object('id',f.id,'nome',f.nome)) FROM admtaxi.funcionarios f WHERE f.empresa_id=r.empresa_id
        AND f.id::text IN (SELECT p->>'funcionarioId' FROM jsonb_array_elements(r.dados->'participantes') p)) AS funcionarios
      FROM admtaxi.requisicoes_viagem r
      WHERE empresa_id=$1 AND id=$2 AND ($3::uuid IS NULL OR solicitante_id=$3) ${lock ? 'FOR UPDATE' : ''}`,
    [auth.empresaId,id,auth.perfil==='GERENTE' ? auth.usuarioId : null]);
    if (!result.rows[0]) throw notFound('Requisicao');
    if (!lock) await this.addRideSummaries(auth, result.rows, client);
    return result.rows[0];
  }
  async create(auth: AuthContext, input: RequisitionInput, metadata: AuditMetadata): Promise<RequisitionRow> {
    if (!['GESTOR','GERENTE'].includes(auth.perfil)) throw forbidden('Somente gestor ou supervisor cria requisicoes.');
    if (input.participantes.some(p => p.avulso?.matricula || p.avulso?.setorId || p.avulso?.email))
      throw forbidden('Somente a portaria completa matricula e setor na conferencia autorizada.');
    const result = await withTransaction(this.database,async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[auth.empresaId,`${auth.usuarioId}:${input.chave}`]);
      const previous = await client.query<RequisitionRow>('SELECT * FROM admtaxi.requisicoes_viagem WHERE empresa_id=$1 AND solicitante_id=$2 AND chave=$3', [auth.empresaId,auth.usuarioId,input.chave]);
      if (previous.rows[0]) {
        if (previous.rows[0].conteudo_hash!==commandHash(input)) throw conflict('Esta requisicao ja foi enviada com outros dados.');
        return previous.rows[0];
      }
      const own = input.participantes.filter(p=>p.avulso?.proprio);
      if (own.length) {
        const self = await this.myPassenger(auth,client);
        if (own.length!==1 || self.funcionario || own[0]!.avulso!.nome!==self.nome.trim())
          throw invalidReference('Revise seu cadastro em Sou passageiro.');
      }
      const { requiresManagerApproval } = await this.validate(client,auth,input);
      const status = auth.perfil === 'GESTOR' || !requiresManagerApproval ? 'AUTORIZADA' : 'PENDENTE';
      const result = await client.query<RequisitionRow>(`INSERT INTO admtaxi.requisicoes_viagem
        (empresa_id,solicitante_id,chave,conteudo_hash,dados,status,decisor_id,decidida_em)
        VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $7::uuid IS NOT NULL THEN CURRENT_TIMESTAMP ELSE NULL END) RETURNING *`,
      [auth.empresaId,auth.usuarioId,input.chave,commandHash(input),JSON.stringify(input),status,auth.perfil==='GESTOR' ? auth.usuarioId : null]);
      const row = result.rows[0]!;
      await this.record(client,auth,row,'CRIAR',metadata);
      await this.emails.enqueue(client,row,row.status); return row;
    });
    this.publish(result); await this.emails.kick(); return result;
  }
  async decide(auth: AuthContext,id: string,decision: { autorizar: boolean; motivo?: string },metadata: AuditMetadata): Promise<RequisitionRow> {
    if (auth.perfil!=='GESTOR') throw forbidden('Somente o gestor autoriza viagens.');
    const result = await withTransaction(this.database,async client => {
      const row = await this.get(auth,id,client,true);
      const status = decision.autorizar ? 'AUTORIZADA' : 'REJEITADA';
      if (row.status===status) return row;
      if (row.status!=='PENDENTE') throw conflict('Esta requisicao ja foi decidida.');
      const updated = await client.query<RequisitionRow>(`UPDATE admtaxi.requisicoes_viagem SET status=$3,decisor_id=$4,motivo=$5,
        decidida_em=CURRENT_TIMESTAMP,atualizada_em=CURRENT_TIMESTAMP WHERE empresa_id=$1 AND id=$2 RETURNING *`,
      [auth.empresaId,id,status,auth.usuarioId,decision.motivo || null]);
      await this.record(client,auth,updated.rows[0]!,status,metadata);
      await this.emails.enqueue(client,updated.rows[0]!,status); return updated.rows[0]!;
    });
    this.publish(result); await this.emails.kick(); return result;
  }
  async dispatch(auth: AuthContext,id: string,participants: RequisitionInput['participantes'],metadata: AuditMetadata,
    valorEncomenda?: string, autorizacoesWhatsapp: string[] = []) {
    if (auth.perfil!=='PORTARIA') throw forbidden('Somente a portaria pode solicitar a corrida apos conferencia.');
    let request: RequisitionRow | undefined;
    // The hook runs inside the ride transaction and locks the request through creation and linking.
    const ride = await this.rides.createConferred(auth,metadata,async client => {
      const row = await this.get(auth,id,client,true);
      request = row;
      if (row.corrida_id) return { existingId: row.corrida_id };
      if (row.status!=='AUTORIZADA') throw conflict('A viagem precisa estar autorizada pelo gestor.');
      const approved = requisicaoSchema.parse(row.dados);
      if (approved.encomenda && (participants.length || (valorEncomenda !== undefined
        && approved.encomenda.valor !== undefined && valorEncomenda !== approved.encomenda.valor))) {
        throw conflict('Mantenha os dados da encomenda autorizada.');
      }
      if (!approved.encomenda && valorEncomenda !== undefined) throw invalidReference('Esta requisicao nao e de encomenda.');
      const data = approved.encomenda
        ? { ...approved, encomenda: { ...approved.encomenda, valor: approved.encomenda.valor ?? valorEncomenda } }
        : conferenceData(approved,participants);
      const { centers, monthly } = await this.validate(client,auth,data,true);
      const resolved = await resolveGuests(client,auth.empresaId,row.id,row.solicitante_id,data.participantes,async (id,before,after) => {
        await this.audit.record(client,{...metadata,empresaId:auth.empresaId,usuarioId:auth.usuarioId,
          entidade:'funcionario',entidadeId:id,acao:'COMPLETAR_PRE_CADASTRO',dadosAnteriores:before,dadosNovos:after});
      });
      return { input: data.encomenda ? parcelRideInput(data) : toRideInput(data,centers,monthly,resolved), complete: async (corridaId: string) => {
        const updated = await client.query<RequisitionRow>(`UPDATE admtaxi.requisicoes_viagem SET status='SOLICITADA',dados=$3,
          corrida_id=$4,conferente_id=$5,atualizada_em=CURRENT_TIMESTAMP WHERE empresa_id=$1 AND id=$2 RETURNING *`,
        [auth.empresaId,id,JSON.stringify(data),corridaId,auth.usuarioId]);
        await this.record(client,auth,updated.rows[0]!,'SOLICITAR',metadata);
        await this.emails.enqueue(client,updated.rows[0]!,'SOLICITADA');
        if (this.whatsapp && !data.encomenda) {
          const allowed = new Set(autorizacoesWhatsapp);
          const employeeIds = data.participantes.filter(person => allowed.has(passengerKey(person)))
            .map(person => resolved.get(passengerKey(person)) ?? person.funcionarioId!);
          await this.whatsapp.enqueue(client,auth,id,corridaId,employeeIds);
        }
      } };
    });
    if (request) this.publish(request);
    await this.emails.kick();
    await this.whatsapp?.kick();
    return ride;
  }
  private publish(row: RequisitionRow): void {
    this.realtime?.publishRequisition({ empresaId: row.empresa_id, id: row.id, solicitanteId: row.solicitante_id });
  }

  private async addRideSummaries(auth: AuthContext, rows: RequisitionRow[], db: QueryExecutor): Promise<void> {
    if (auth.perfil !== 'PORTARIA') return;
    const ids = rows.flatMap(row => row.corrida_id ? [row.corrida_id] : []);
    if (!ids.length) return;
    const result = await db.query<RequisitionRideSummary & { id: string }>(
      `SELECT c.id,c.status,p.nome AS "motoristaNome",
         CASE WHEN c.encomenda IS NOT NULL THEN 2 ELSE
           (SELECT count(*)::int FROM admtaxi.corrida_paradas s WHERE s.empresa_id=c.empresa_id AND s.corrida_id=c.id) END AS "paradasTotal",
         CASE WHEN c.encomenda IS NOT NULL THEN (c.embarque_em IS NOT NULL)::int + (c.desembarque_em IS NOT NULL)::int ELSE
           (SELECT count(*)::int FROM admtaxi.corrida_paradas s WHERE s.empresa_id=c.empresa_id AND s.corrida_id=c.id AND s.estado='CONCLUIDA') END AS "paradasConcluidas",
         (SELECT count(*)::int FROM admtaxi.corrida_participacoes cp WHERE cp.empresa_id=c.empresa_id AND cp.corrida_id=c.id AND cp.estado='AUSENTE') AS "passageirosAusentes"
       FROM admtaxi.corridas c LEFT JOIN admtaxi.prestadores p ON p.empresa_id=c.empresa_id AND p.id=c.prestador_id
       WHERE c.empresa_id=$1 AND c.id=ANY($2::uuid[])`, [auth.empresaId, ids]);
    const summaries = new Map(result.rows.map(({ id, ...summary }) => [id, summary]));
    for (const row of rows) row.corridaResumo = row.corrida_id ? summaries.get(row.corrida_id) ?? null : null;
  }
  private async validate(client: QueryExecutor,auth: AuthContext,input: RequisitionInput,complete = false) {
    if (input.tipo==='AGENDADA' && new Date(input.agendadaPara!).getTime()<=Date.now()) throw invalidReference('Informe um horario futuro para a viagem agendada.');
    const scope = await new OperationalScopeService(this.database).resolve(auth,client);
    const company = await client.query<{ modo_cobranca: string; exige_aprovacao_gestor: boolean }>(
      'SELECT modo_cobranca,exige_aprovacao_gestor FROM admtaxi.empresas WHERE id=$1 AND ativo FOR SHARE',[auth.empresaId]);
    if (!company.rows[0]) throw forbidden('Empresa inativa.');
    const monthly = company.rows[0].modo_cobranca==='MENSAL_FIXO';
    const requiresManagerApproval = company.rows[0].exige_aprovacao_gestor;
    if (input.encomenda) {
      const { centroCustoId, valor } = input.encomenda;
      if (!centerAllowed(scope, centroCustoId)) throw forbidden('Centro de custo fora do seu escopo.');
      const center = await client.query(`SELECT c.id FROM admtaxi.centros_custo c JOIN admtaxi.setores s
        ON s.empresa_id=c.empresa_id AND s.id=c.setor_id
        WHERE c.empresa_id=$1 AND c.id=$2 AND c.ativo AND s.ativo FOR SHARE OF c,s`, [auth.empresaId,centroCustoId]);
      if (!center.rowCount) throw invalidReference('Selecione um centro de custo com setor ativo.');
      if (monthly && valor !== undefined) throw invalidReference('Encomendas no mensal fixo nao possuem valor individual.');
      if (complete && !monthly && valor === undefined) throw invalidReference('Informe o valor da encomenda antes de liberar.');
      return { monthly, requiresManagerApproval, centers: new Map<string,string>() };
    }
    const employees = await client.query<{ id: string; centro_custo_id: string; nome: string; telefone: string | null }>(`SELECT f.id,f.centro_custo_id,f.nome,f.telefone FROM admtaxi.funcionarios f
      JOIN admtaxi.centros_custo c ON c.empresa_id=f.empresa_id AND c.id=f.centro_custo_id AND c.ativo
      JOIN admtaxi.setores s ON s.empresa_id=c.empresa_id AND s.id=c.setor_id AND s.ativo
      WHERE f.empresa_id=$1 AND f.id=ANY($2::uuid[]) AND f.ativo AND NOT f.avulso FOR SHARE OF f,c,s`, [auth.empresaId,input.participantes.flatMap(p => p.funcionarioId ? [p.funcionarioId] : [])]);
    if (employees.rows.length!==input.participantes.filter(p=>p.funcionarioId).length || employees.rows.some(p => !centerAllowed(scope,p.centro_custo_id)))
      throw invalidReference('Revise os funcionarios e centros de custo ativos dentro do seu escopo.');
    const missing = employees.rows.filter(p => !passengerPhone(p.telefone));
    if (missing.length) throw invalidReference('Corrija o telefone com DDD no cadastro de: ' + missing.map(p => p.nome).join(', ') + '.');
    const centers = new Map(employees.rows.map(p => [p.id,p.centro_custo_id]));
    for (const person of input.participantes) {
      if (!person.avulso) continue;
      const id=person.avulso.centroCustoId;
      if (!centerAllowed(scope,id)) throw forbidden('Centro de custo do avulso fora do seu escopo.');
      const found=await client.query<{id:string;setor_id:string}>(`SELECT c.id,c.setor_id FROM admtaxi.centros_custo c JOIN admtaxi.setores s ON s.empresa_id=c.empresa_id AND s.id=c.setor_id
        WHERE c.empresa_id=$1 AND c.id=$2 AND c.ativo AND s.ativo FOR SHARE OF c,s`,[auth.empresaId,id]);
      if (!found.rowCount) throw invalidReference('Selecione um centro de custo com setor ativo para o avulso.');
      if (complete && person.avulso.setorId!==found.rows[0]!.setor_id)
        throw invalidReference('O setor informado deve corresponder ao centro de custo autorizado.');
      centers.set(person.avulso.id,id);
    }
    if (monthly && input.participantes.some(p => p.valor!==undefined)) throw invalidReference('Empresa com mensalidade fixa: nao informe valores individuais.');
    if (complete && !monthly && input.participantes.some(p => p.valor===undefined)) throw invalidReference('Informe o valor de cada funcionario antes de solicitar.');
    return { monthly,requiresManagerApproval,centers };
  }
  private authorize(auth: AuthContext): void { if (!['GESTOR','GERENTE','PORTARIA'].includes(auth.perfil)) throw forbidden(); }
  private record(client: QueryExecutor,auth: AuthContext,row: RequisitionRow,action: string,metadata: AuditMetadata) {
    return this.audit.record(client,{ ...metadata,empresaId: auth.empresaId,usuarioId: auth.usuarioId,
      entidade: 'requisicoes_viagem',entidadeId: row.id,acao: action,dadosAnteriores: null,dadosNovos: row });
  }
}
