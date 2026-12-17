import { randomUUID } from 'node:crypto';
import { passengerPhone } from './passenger-phone';
import { z } from 'zod';
import { coordinate, passengerMoney } from '../corridas/itinerary';
import { corridaCreateSchema, type CorridaCreateInput } from '../corridas/corrida.schemas';
import { parcelSchema } from '../corridas/parcel';
import type { StatusCorrida } from '../corridas/corrida.types';
import { conflict, invalidReference } from '../../shared/errors/app-error';

export const addressSchema = z.object({ descricao: z.string().trim().min(3).max(1000),
  latitude: coordinate.pipe(z.number().min(-90).max(90)), longitude: coordinate.pipe(z.number().min(-180).max(180)) }).strict();
const phoneSchema = z.string().trim().max(30).transform(v => passengerPhone(v) ?? '')
  .pipe(z.string().min(1, 'Informe o telefone com DDD.'));
const guestSchema = z.object({ id: z.string().uuid(), nome: z.string().trim().min(2).max(150),
  proprio: z.literal(true).optional(),
  telefone: phoneSchema,
  email: z.email().trim().toLowerCase().max(254).optional(),
  centroCustoId: z.string().uuid('Selecione o centro de custo do pre-cadastro.'),
  matricula: z.string().trim().min(1).max(50).transform(v => v.toUpperCase()).optional(),
  setorId: z.string().uuid('Selecione o setor do funcionario.').optional(),
}).strict();
export const completedGuestSchema = guestSchema.extend({ telefone: phoneSchema,
  matricula: z.string().trim().min(1, 'Informe a matricula.').max(50).transform(v => v.toUpperCase()),
  setorId: z.string().uuid('Selecione o setor do funcionario.'),
});
const passengerSchema = z.object({ funcionarioId: z.string().uuid().optional(), avulso: guestSchema.optional(),
  origem: addressSchema.nullable().optional(), destino: addressSchema.nullable().optional(), valor: passengerMoney.optional()
}).strict().refine(p => !!p.funcionarioId !== !!p.avulso, { message: 'Selecione um funcionario ou informe um avulso, nunca os dois.' });
export const passengerKey = (p: { funcionarioId?: string; avulso?: { id: string } }): string => p.funcionarioId ?? p.avulso?.id ?? '';
export const requisicaoSchema = z.object({
  chave: z.string().uuid(), tipo: z.enum(['IMEDIATA','AGENDADA']),
  agendadaPara: z.string().datetime({ offset: true }).nullable().optional(),
  observacao: z.string().trim().max(2000).optional(),
  participantes: z.array(passengerSchema).max(16),
  encomenda: parcelSchema.extend({
    centroCustoId: z.string().uuid('Selecione um centro de custo.'),
    origem: addressSchema, destino: addressSchema, valor: passengerMoney.optional(),
  }).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.encomenda ? value.participantes.length !== 0 : value.participantes.length === 0)
    ctx.addIssue({ code: 'custom', path: ['participantes'], message: 'Informe a encomenda ou os passageiros, sem misturar os dois.' });
  if (new Set(value.participantes.map(passengerKey)).size !== value.participantes.length
    || new Set(value.participantes.filter(p=>p.avulso?.telefone).map(p=>p.avulso!.telefone)).size !== value.participantes.filter(p=>p.avulso?.telefone).length)
    ctx.addIssue({ code: 'custom', path: ['participantes'], message: 'Nao repita funcionarios.' });
  if (value.tipo === 'AGENDADA' && !value.agendadaPara)
    ctx.addIssue({ code: 'custom', path: ['agendadaPara'], message: 'Informe data e horario.' });
  if (value.tipo === 'IMEDIATA' && value.agendadaPara)
    ctx.addIssue({ code: 'custom', path: ['agendadaPara'], message: 'Viagem imediata nao deve possuir agendamento.' });
});
export type RequisitionInput = z.infer<typeof requisicaoSchema>;
export type RequisitionRideSummary = { status: StatusCorrida; motoristaNome: string | null;
  paradasTotal: number; paradasConcluidas: number; passageirosAusentes: number };
export type RequisitionRow = { id: string; empresa_id: string; solicitante_id: string; dados: RequisitionInput;
  status: 'PENDENTE' | 'AUTORIZADA' | 'REJEITADA' | 'SOLICITADA'; corrida_id: string | null;
  decisor_id?: string | null;
  motivo: string | null; criada_em: string; conteudo_hash: string; solicitante?: string; corridaStatus?: StatusCorrida | null;
  encomendaCentroCusto?: string | null; corridaResumo?: RequisitionRideSummary | null };
export const decisionSchema = z.object({ autorizar: z.boolean(), motivo: z.string().trim().max(1000).optional() }).strict()
  .refine(v => v.autorizar || (v.motivo?.length ?? 0) >= 5, { path: ['motivo'], message: 'Informe o motivo da recusa (minimo 5 caracteres).' });
export const conferenceSchema = z.object({
  participantes: requisicaoSchema.shape.participantes, valorEncomenda: passengerMoney.optional(),
  autorizacoesWhatsapp: z.array(z.string().uuid()).max(16).optional(),
}).strict();

// Conference may complete missing information, but never replace the approved employees or known addresses.
export function conferenceData(approved: RequisitionInput, participants: RequisitionInput['participantes']): RequisitionInput {
  if (participants.length !== approved.participantes.length) throw conflict('Mantenha os funcionarios da requisicao autorizada.');
  return { ...approved, participantes: approved.participantes.map(person => {
    const candidate = participants.find(p => passengerKey(p) === passengerKey(person));
    if (!candidate) throw conflict('Mantenha os funcionarios da requisicao autorizada.');
    if (candidate.avulso?.proprio!==person.avulso?.proprio || (candidate.avulso?.proprio && candidate.avulso.email)
      || candidate.funcionarioId!==person.funcionarioId || candidate.avulso?.nome!==person.avulso?.nome
      || (person.avulso?.telefone && candidate.avulso?.telefone!==person.avulso.telefone) || candidate.avulso?.centroCustoId!==person.avulso?.centroCustoId)
      throw conflict('Mantenha os passageiros e centros de custo da requisicao autorizada.');
    for (const field of ['origem','destino'] as const) {
      if (person[field] && (candidate[field]?.descricao !== person[field].descricao
        || candidate[field]?.latitude !== person[field].latitude || candidate[field]?.longitude !== person[field].longitude))
        throw conflict('O endereco autorizado nao pode ser alterado na conferencia. Crie uma nova requisicao.');
      if (!candidate[field]) throw invalidReference('Preencha origem e destino de todos os funcionarios.');
    }
    if (person.valor !== undefined && candidate.valor !== person.valor) throw conflict('Mantenha o valor autorizado.');
    if (candidate.avulso) {
      const completed = completedGuestSchema.safeParse(candidate.avulso);
      if (!completed.success) throw invalidReference('Complete matricula, setor e telefone com DDD do pre-cadastro.');
      return { ...candidate, avulso: completed.data };
    }
    return candidate;
  }) };
}
export function toRideInput(data: RequisitionInput, centers: Map<string,string>, monthly: boolean, resolved = new Map<string,string>()) {
  const points = data.participantes.map(p => ({ person: p, pickup: randomUUID(), dropoff: randomUUID() }));
  const paradas = [...points.map(p => ({ id: p.pickup, ...p.person.origem! })),
    ...points.map(p => ({ id: p.dropoff, ...p.person.destino! }))];
  const first = data.participantes[0]!;
  return corridaCreateSchema.parse({ chaveSolicitacao: data.chave, funcionarioId: resolved.get(passengerKey(first)) ?? first.funcionarioId,
    centroCustoId: centers.get(passengerKey(first)), tipo: data.tipo, agendadaPara: data.agendadaPara ?? null,
    quantidadePassageiros: points.length, observacaoSolicitante: data.observacao || null,
    origemDescricao: paradas[0]!.descricao, origemLatitude: paradas[0]!.latitude, origemLongitude: paradas[0]!.longitude,
    destinoDescricao: paradas.at(-1)!.descricao, destinoLatitude: paradas.at(-1)!.latitude, destinoLongitude: paradas.at(-1)!.longitude,
    itinerario: { paradas, participantes: points.map(p => ({ funcionarioId: resolved.get(passengerKey(p.person)) ?? p.person.funcionarioId,
      centroCustoId: centers.get(passengerKey(p.person)), ...(!monthly ? { valor: p.person.valor } : {}),
      embarqueId: p.pickup, desembarqueId: p.dropoff })) } });
}

export function parcelRideInput(data: RequisitionInput): CorridaCreateInput {
  const { centroCustoId, origem, destino, valor, ...encomenda } = data.encomenda!;
  return {
    encomenda, centroCustoId, funcionarioId: null, quantidadePassageiros: 0,
    tipo: data.tipo, agendadaPara: data.agendadaPara ? new Date(data.agendadaPara) : null,
    origemDescricao: origem.descricao, origemLatitude: origem.latitude, origemLongitude: origem.longitude,
    destinoDescricao: destino.descricao, destinoLatitude: destino.latitude, destinoLongitude: destino.longitude,
    valorEstimado: valor, observacaoSolicitante: data.observacao,
  };
}
