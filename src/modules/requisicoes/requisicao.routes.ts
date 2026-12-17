import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../shared/http/async-handler';
import { uuidParamsSchema, type UuidParams } from '../../shared/validation/common.schemas';
import { getValidatedParams, validateBody, validateParams } from '../../shared/validation/validate';
import { authorize, requireAuthContext } from '../auth/auth.middleware';
import { auditMetadataFromRequest } from '../auditoria/audit.types';
import { conferenceSchema, decisionSchema, requisicaoSchema } from './requisicao.schemas';
import type { RequisitionService } from './requisicao.service';
import type { RequisitionAccessService } from './requisition-access';
import { unavailable } from '../../shared/errors/app-error';

export function requisitionRouter(service: RequisitionService, access?: RequisitionAccessService, automaticWhatsApp = false): Router {
  const router = Router();
  router.use(authorize('GESTOR','GERENTE','PORTARIA'));
  router.get('/meu-passageiro',authorize('GESTOR','GERENTE'),asyncHandler(async (req,res) => {
    res.set('Cache-Control','no-store').json({data: await service.myPassenger(requireAuthContext(req))});
  }));
  router.get('/',asyncHandler(async (req,res) => {
    const offset = z.coerce.number().int().min(0).max(100000).default(0).parse(req.query.offset);
    const auth = requireAuthContext(req);
    const rows = await service.list(auth,offset);
    res.json({ data: auth.perfil==='PORTARIA' ? rows.map(row => ({ ...row, whatsappAutomatico: automaticWhatsApp })) : rows });
  }));
  router.post('/',authorize('GESTOR','GERENTE'),validateBody(requisicaoSchema),asyncHandler(async (req,res) => {
    res.status(201).json({ data: await service.create(requireAuthContext(req),requisicaoSchema.parse(req.body),auditMetadataFromRequest(req)) });
  }));
  router.get('/:id',validateParams(uuidParamsSchema),asyncHandler(async (req,res) => {
    const auth = requireAuthContext(req);
    const row = await service.get(auth,getValidatedParams<UuidParams>(req).id);
    res.json({ data: auth.perfil==='PORTARIA' ? { ...row, whatsappAutomatico: automaticWhatsApp } : row });
  }));
  router.post('/:id/decisao',authorize('GESTOR'),validateParams(uuidParamsSchema),validateBody(decisionSchema),asyncHandler(async (req,res) => {
    res.json({ data: await service.decide(requireAuthContext(req),getValidatedParams<UuidParams>(req).id,decisionSchema.parse(req.body),auditMetadataFromRequest(req)) });
  }));
  router.post('/:id/solicitar',authorize('PORTARIA'),validateParams(uuidParamsSchema),validateBody(conferenceSchema),asyncHandler(async (req,res) => {
    const { participantes, valorEncomenda, autorizacoesWhatsapp } = conferenceSchema.parse(req.body);
    const ride = await service.dispatch(requireAuthContext(req),getValidatedParams<UuidParams>(req).id,participantes,auditMetadataFromRequest(req),valorEncomenda,autorizacoesWhatsapp);
    res.json({ data: { id: ride.id } });
  }));
  router.get('/:id/acessos',authorize('PORTARIA'),validateParams(uuidParamsSchema),asyncHandler(async (req,res) => {
    if (!access) throw unavailable('Envio de acesso nao configurado.');
    res.setHeader('Cache-Control','no-store');
    res.json({data:await access.list(requireAuthContext(req),getValidatedParams<UuidParams>(req).id)});
  }));
  const accessParams = z.object({id:z.string().uuid(),funcionarioId:z.string().uuid()}).strict();
  router.post('/:id/acessos/:funcionarioId/whatsapp',authorize('PORTARIA'),validateParams(accessParams),
    validateBody(z.object({}).strict()),asyncHandler(async (req,res) => {
      res.status(410).json({erro:{codigo:'ENVIO_MANUAL_REMOVIDO',mensagem:'O envio pelo WhatsApp e realizado automaticamente.'}});
    }));
  return router;
}
