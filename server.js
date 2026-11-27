import express from 'express';
import bcrypt from 'bcryptjs';
import { PrismaClient } from './prisma/generated/client-intern-accounts/index.js';
import { fileURLToPath } from 'node:url';
import { mkdirSync, unlinkSync, existsSync, readFileSync } from 'node:fs';
import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import multer from 'multer';

const app = express();
const prisma = new PrismaClient();
const port = process.env.PORT || 3000;
const sessionSecret = process.env.SESSION_SECRET || 'rede-acolhe-local-development-secret';
if (process.env.NODE_ENV === 'production' && (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32)) {
  throw new Error('Configure SESSION_SECRET com pelo menos 32 caracteres em produção.');
}
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/uploads', (_req, res) => res.status(404).json({ error: 'Arquivo não encontrado.' }));
app.use('/vendor/quill', express.static(fileURLToPath(new URL('./node_modules/quill/dist/', import.meta.url))));
app.use(express.static('public'));
const uploadDir = fileURLToPath(new URL('./public/uploads/', import.meta.url));
mkdirSync(uploadDir, { recursive: true });
const pdfUpload = multer({
  storage: multer.diskStorage({ destination: uploadDir, filename: (_req, file, cb) => cb(null, `${randomUUID()}.pdf`) }),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => file.mimetype === 'application/pdf' && file.originalname.toLowerCase().endsWith('.pdf')
    ? cb(null, true) : cb(new Error('Envie um arquivo PDF válido.'))
});

function makeSession(user) {
  const payload = Buffer.from(JSON.stringify({ id: user.id, exp: Date.now() + 7 * 24 * 60 * 60 * 1000 })).toString('base64url');
  const signature = createHmac('sha256', sessionSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
function getSessionUser(req) {
  const value = (req.headers.cookie || '').split('; ').find(item => item.startsWith('rede_session='))?.split('=').slice(1).join('=');
  if (!value) return null;
  const [payload, signature] = value.split('.');
  if (!payload || !signature) return null;
  const expected = createHmac('sha256', sessionSecret).update(payload).digest();
  let actual;
  try { actual = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return session.exp > Date.now() ? session : null;
  } catch { return null; }
}
async function requireUser(req, res, next) {
  const session = getSessionUser(req);
  if (!session) return res.status(401).json({ error: 'Sua sessão expirou. Entre novamente.' });
  const user = await prisma.user.findUnique({ where: { id: session.id }, select: { id: true, name: true, email: true, city: true, role: true, active: true, specialty: true, modality: true, credits: true, createdAt: true } });
  if (!user) return res.status(401).json({ error: 'Sua sessão expirou. Entre novamente.' });
  if (!user.active) {
    res.clearCookie('rede_session', { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/' });
    return res.status(401).json({ error: 'Esta conta está desativada. Entre em contato com a equipe da Rede Acolhe.' });
  }
  if (user.role === 'professional') {
    const profile = await prisma.professional.findUnique({ where: { userId: user.id }, select: { plan: true } });
    user.professionalPlan = profile?.plan || 'free';
  }
  req.user = user;
  next();
}
function requireAdmin(req, res, next) {
  return requireUser(req, res, () => req.user.role === 'admin'
    ? next()
    : res.status(403).json({ error: 'Acesso restrito à administração.' }));
}
function requireProfessional(req, res, next) {
  return requireUser(req, res, () => {
    if (req.user.role !== 'professional') return res.status(403).json({ error: 'Acesso restrito a profissionais cadastrados.' });
    (async () => {
      let profile = await prisma.professional.findUnique({ where: { userId: req.user.id } });
      if (!profile) {
        const initials = req.user.name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
        const specialty = req.user.specialty || 'Profissional especializado';
        profile = await prisma.professional.create({ data: { userId: req.user.id, initials, name: req.user.name, specialty, city: req.user.city || 'Não informado', modality: req.user.modality || 'Online', rating: 'Novo', tags: specialty } });
      }
      req.professional = profile;
      next();
    })().catch(next);
  });
}
function requireProfessionalPro(req, res, next) {
  return requireProfessional(req, res, () => req.professional?.plan === 'pro'
    ? next()
    : res.status(403).json({ error: 'Este recurso está disponível no Plano PRO.' }));
}
function requireMember(req, res, next) {
  return requireUser(req, res, () => ['family', 'professional', 'intern'].includes(req.user.role)
    ? next()
    : res.status(403).json({ error: 'Acesso indisponível para esse perfil.' }));
}
function requireIntern(req, res, next) {
  return requireUser(req, res, () => req.user.role === 'intern'
    ? next()
    : res.status(403).json({ error: 'A validação de atividades é restrita a estagiários.' }));
}
function activityFields(body) {
  const fields = ['category', 'age', 'level', 'title', 'description', 'objective', 'steps'];
  const data = Object.fromEntries(fields.map(field => [field, String(body[field] || '').trim()]));
  if (fields.some(field => !data[field])) return null;
  return data;
}

app.get('/api/atividades', async (req, res) => {
  const where = { status: 'approved' };
  if (req.query.categoria && req.query.categoria !== 'Todas') where.category = req.query.categoria;
  if (req.query.nivel && req.query.nivel !== 'Todos') where.level = req.query.nivel;
  const activities = await prisma.activity.findMany({ where, select: { id: true, format: true, category: true, age: true, level: true, title: true, description: true, objective: true, steps: true, pdfUrl: true } });
  res.json(activities.map(({ pdfUrl, ...activity }) => ({ ...activity, hasPdf: Boolean(pdfUrl) })));
});
app.get('/api/admin/atividades-passo-a-passo', requireAdmin, async (_req, res) => {
  res.json(await prisma.activity.findMany({ where: { format: 'step_by_step' }, orderBy: { title: 'asc' } }));
});
app.post('/api/admin/atividades-passo-a-passo', requireAdmin, async (req, res) => {
  const data = activityFields(req.body);
  if (!data) return res.status(400).json({ error: 'Preencha todos os campos da atividade, incluindo o passo a passo.' });
  const activity = await prisma.activity.create({ data: { ...data, format: 'step_by_step', status: 'approved' } });
  res.status(201).json(activity);
});
app.put('/api/admin/atividades-passo-a-passo/:id', requireAdmin, async (req, res) => {
  const data = activityFields(req.body);
  if (!data) return res.status(400).json({ error: 'Preencha todos os campos da atividade, incluindo o passo a passo.' });
  const existing = await prisma.activity.findFirst({ where: { id: req.params.id, format: 'step_by_step' } });
  if (!existing) return res.status(404).json({ error: 'Atividade passo a passo não encontrada.' });
  res.json(await prisma.activity.update({ where: { id: existing.id }, data }));
});
app.delete('/api/admin/atividades-passo-a-passo/:id', requireAdmin, async (req, res) => {
  const existing = await prisma.activity.findFirst({ where: { id: req.params.id, format: 'step_by_step' } });
  if (!existing) return res.status(404).json({ error: 'Atividade passo a passo não encontrada.' });
  await prisma.activity.delete({ where: { id: existing.id } });
  res.json({ message: 'Atividade removida.' });
});
app.get('/api/profissionais', async (req, res) => {
  const where = {};
  if (req.query.especialidade && req.query.especialidade !== 'Todas') where.specialty = req.query.especialidade;
  if (req.query.modalidade && req.query.modalidade !== 'Todas') where.modality = req.query.modalidade;
  if (req.query.cidade) where.city = { contains: req.query.cidade };
  res.json(await prisma.professional.findMany({ where, orderBy: [{ plan: 'desc' }, { name: 'asc' }], select: { id: true, initials: true, name: true, specialty: true, city: true, modality: true, rating: true, tags: true, bio: true, plan: true } }));
});
app.get('/api/profissionais/:id', async (req, res) => {
  const profile = await prisma.professional.findUnique({ where: { id: req.params.id } });
  if (!profile) return res.status(404).json({ error: 'Perfil profissional não encontrado.' });
  const updated = await prisma.professional.update({ where: { id: profile.id }, data: { profileViews: { increment: 1 } } });
  res.json({ id: updated.id, initials: updated.initials, name: updated.name, specialty: updated.specialty, city: updated.city, modality: updated.modality, rating: updated.rating, tags: updated.tags, bio: updated.bio, licenseType: updated.licenseType, licenseNumber: updated.licenseNumber, plan: updated.plan, hasAppointments: updated.plan === 'pro' && Boolean(updated.userId) });
});
app.get('/api/profissionais/:id/atendimentos', async (req, res) => {
  const professional = await prisma.professional.findUnique({ where: { id: req.params.id }, select: { userId: true, plan: true } });
  if (!professional?.userId || professional.plan !== 'pro') return res.json([]);
  res.json(await prisma.appointmentService.findMany({ where: { professionalId: professional.userId, active: true }, select: { id: true, title: true, description: true, modality: true, duration: true, price: true, availability: true } }));
});
app.post('/api/solicitacoes', async (req, res) => {
  const { serviceId, requesterName, requesterEmail, requesterPhone, childAge, preferredTime, message } = req.body;
  if (!serviceId || !requesterName?.trim() || !requesterEmail?.trim() || !requesterPhone?.trim() || !message?.trim()) return res.status(400).json({ error: 'Preencha seu nome, e-mail, telefone e conte como podemos ajudar.' });
  const service = await prisma.appointmentService.findFirst({ where: { id: serviceId, active: true } });
  if (!service) return res.status(404).json({ error: 'Este atendimento não está disponível no momento.' });
  const professional = await prisma.professional.findUnique({ where: { userId: service.professionalId }, select: { plan: true } });
  if (professional?.plan !== 'pro') return res.status(404).json({ error: 'Este atendimento não está disponível no momento.' });
  const request = await prisma.appointmentRequest.create({ data: { serviceId, requesterName: requesterName.trim(), requesterEmail: requesterEmail.trim().toLowerCase(), requesterPhone: requesterPhone.trim(), childAge: String(childAge || '').trim() || null, preferredTime: String(preferredTime || '').trim() || null, message: message.trim() } });
  res.status(201).json({ id: request.id, message: 'Solicitação enviada. O profissional poderá entrar em contato com você.' });
});

function uploadedPdfUrl(file) { return file ? `/uploads/${file.filename}` : null; }
function isValidPdf(file) { return Boolean(file && readFileSync(file.path).subarray(0, 5).toString() === '%PDF-'); }
function removeUploadedPdf(url) {
  if (url && /^\/uploads\/[a-f0-9-]+\.pdf$/i.test(url)) {
    const path = fileURLToPath(new URL(url.slice(1), new URL('./public/', import.meta.url)));
    if (existsSync(path)) unlinkSync(path);
  }
}
function professionalActivityFields(body) {
  const fields = ['category', 'age', 'level', 'title', 'description', 'objective'];
  const data = Object.fromEntries(fields.map(field => [field, String(body[field] || '').trim()]));
  return fields.some(field => !data[field]) ? null : data;
}
app.get('/api/minhas-atividades', requireMember, async (req, res) => {
  res.json(await prisma.activity.findMany({ where: { ownerId: req.user.id, format: 'standard' }, orderBy: { createdAt: 'desc' } }));
});
app.post('/api/minhas-atividades', requireMember, pdfUpload.single('pdf'), async (req, res) => {
  const data = professionalActivityFields(req.body);
  if (!data || !req.file || !isValidPdf(req.file)) { if (req.file) removeUploadedPdf(uploadedPdfUrl(req.file)); return res.status(400).json({ error: 'Preencha os dados da atividade e envie um PDF válido.' }); }
  const activity = await prisma.activity.create({ data: { ...data, format: 'standard', status: 'pending', ownerId: req.user.id, pdfUrl: uploadedPdfUrl(req.file) } });
  res.status(201).json(activity);
});
app.put('/api/minhas-atividades/:id', requireMember, pdfUpload.single('pdf'), async (req, res) => {
  const data = professionalActivityFields(req.body);
  const existing = await prisma.activity.findFirst({ where: { id: req.params.id, ownerId: req.user.id, format: 'standard' } });
  if (!data || !existing || (req.file && !isValidPdf(req.file))) { if (req.file) removeUploadedPdf(uploadedPdfUrl(req.file)); return res.status(!existing ? 404 : 400).json({ error: !existing ? 'Atividade não encontrada.' : 'Revise os dados e envie um PDF válido.' }); }
  const updated = await prisma.activity.update({ where: { id: existing.id }, data: { ...data, status: 'pending', reviewedById: null, reviewedAt: null, reviewNote: null, ...(req.file ? { pdfUrl: uploadedPdfUrl(req.file) } : {}) } });
  if (req.file) removeUploadedPdf(existing.pdfUrl);
  res.json(updated);
});
app.delete('/api/minhas-atividades/:id', requireMember, async (req, res) => {
  const existing = await prisma.activity.findFirst({ where: { id: req.params.id, ownerId: req.user.id, format: 'standard' } });
  if (!existing) return res.status(404).json({ error: 'Atividade não encontrada.' });
  await prisma.activity.delete({ where: { id: existing.id } });
  removeUploadedPdf(existing.pdfUrl);
  res.json({ message: 'Atividade removida.' });
});
app.get('/api/minhas-atividades/:id/pdf', requireMember, async (req, res) => {
  const activity = await prisma.activity.findFirst({ where: { id: req.params.id, ownerId: req.user.id, format: 'standard' } });
  if (!activity?.pdfUrl) return res.status(404).json({ error: 'Arquivo não encontrado.' });
  const path = fileURLToPath(new URL(activity.pdfUrl.slice(1), new URL('./public/', import.meta.url)));
  if (!existsSync(path)) return res.status(404).json({ error: 'Arquivo não encontrado.' });
  res.download(path);
});

app.get('/api/estagio/validacoes', requireIntern, async (_req, res) => {
  const pending = await prisma.activity.findMany({ where: { format: 'standard', status: 'pending', pdfUrl: { not: null } }, include: { owner: { select: { id: true, name: true, role: true } } }, orderBy: { createdAt: 'asc' } });
  res.json(pending.filter(activity => activity.ownerId !== _req.user.id).map(({ pdfUrl, ...activity }) => ({ ...activity, hasPdf: Boolean(pdfUrl) })));
});
app.get('/api/estagio/validacoes/:id/pdf', requireIntern, async (req, res) => {
  const activity = await prisma.activity.findFirst({ where: { id: req.params.id, format: 'standard', status: 'pending', pdfUrl: { not: null }, ownerId: { not: req.user.id } } });
  if (!activity?.pdfUrl) return res.status(404).json({ error: 'Arquivo não encontrado ou atividade não disponível para validação.' });
  const path = fileURLToPath(new URL(activity.pdfUrl.slice(1), new URL('./public/', import.meta.url)));
  if (!existsSync(path)) return res.status(404).json({ error: 'Arquivo não encontrado.' });
  res.download(path);
});
app.patch('/api/estagio/validacoes/:id', requireIntern, async (req, res) => {
  const decision = req.body.decision;
  const reviewNote = String(req.body.reviewNote || '').trim().slice(0, 1000);
  if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: 'Escolha aprovar ou recusar a atividade.' });
  if (decision === 'rejected' && !reviewNote) return res.status(400).json({ error: 'Explique brevemente o que precisa ser ajustado antes de recusar.' });
  const activity = await prisma.activity.findFirst({ where: { id: req.params.id, format: 'standard', status: 'pending', pdfUrl: { not: null }, ownerId: { not: req.user.id } } });
  if (!activity) return res.status(404).json({ error: 'Atividade não encontrada ou já validada.' });
  if (!activity.ownerId) return res.status(400).json({ error: 'Esta atividade não está vinculada a uma pessoa que possa receber crédito.' });
  const result = await prisma.$transaction(async tx => {
    const changed = await tx.activity.updateMany({ where: { id: activity.id, status: 'pending' }, data: { status: decision, reviewedById: req.user.id, reviewedAt: new Date(), reviewNote } });
    if (!changed.count) throw new Error('Esta atividade já foi validada por outra pessoa.');
    if (decision === 'approved') {
      const priorAward = await tx.creditTransaction.findUnique({ where: { submissionId: activity.id } });
      if (!priorAward) {
        await tx.user.update({ where: { id: activity.ownerId }, data: { credits: { increment: 1 } } });
        await tx.creditTransaction.create({ data: { userId: activity.ownerId, amount: 1, kind: 'contribution_approved', submissionId: activity.id } });
      }
    }
    return tx.activity.findUnique({ where: { id: activity.id }, select: { id: true, status: true, reviewNote: true } });
  });
  res.json({ ...result, message: decision === 'approved' ? 'Atividade aprovada. 1 crédito foi enviado à pessoa autora.' : 'Atividade recusada. A pessoa autora poderá corrigi-la e reenviar.' });
});

app.get('/api/creditos', requireUser, async (req, res) => {
  const transactions = await prisma.creditTransaction.findMany({ where: { userId: req.user.id }, orderBy: { createdAt: 'desc' }, take: 100 });
  res.json({ balance: req.user.credits, transactions });
});
app.get('/api/atividades/:id/download', requireUser, async (req, res) => {
  const activity = await prisma.activity.findFirst({ where: { id: req.params.id, format: 'standard', status: 'approved' }, select: { id: true, title: true, pdfUrl: true } });
  if (!activity?.pdfUrl) return res.status(404).json({ error: 'Este PDF aprovado não está disponível.' });
  const path = fileURLToPath(new URL(activity.pdfUrl.slice(1), new URL('./public/', import.meta.url)));
  if (!existsSync(path)) return res.status(404).json({ error: 'O arquivo não foi encontrado.' });
  try {
    await prisma.$transaction(async tx => {
      const charged = await tx.user.updateMany({ where: { id: req.user.id, credits: { gt: 0 } }, data: { credits: { decrement: 1 } } });
      if (!charged.count) throw new Error('Você não tem créditos disponíveis. Envie uma atividade para validação e ganhe 1 crédito.');
      await tx.creditTransaction.create({ data: { userId: req.user.id, amount: -1, kind: 'activity_download', activityId: activity.id } });
    });
  } catch (error) { return res.status(402).json({ error: error.message || 'Não foi possível usar seu crédito.' }); }
  res.download(path, `${activity.title.replace(/[^\p{L}\p{N}\-_ ]/gu, '').trim() || 'atividade'}.pdf`);
});

function offeringFields(body) {
  const title = String(body.title || '').trim();
  const description = String(body.description || '').trim();
  const modality = String(body.modality || '').trim();
  const availability = String(body.availability || '').trim();
  const duration = Number(body.duration);
  const price = String(body.price || '').trim() || null;
  if (!title || !description || !availability || !['Online', 'Presencial', 'Híbrido'].includes(modality) || !Number.isInteger(duration) || duration < 10 || duration > 480) return null;
  return { title, description, modality, duration, availability, price };
}
app.get('/api/profissional/perfil', requireProfessional, async (req, res) => {
  const { id, initials, name, specialty, city, modality, tags, bio, licenseType, licenseNumber } = req.professional;
  res.json({ id, initials, name, specialty, city, modality, tags, bio, licenseType, licenseNumber });
});
app.put('/api/profissional/perfil', requireProfessional, async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 120);
  const specialty = String(req.body.specialty || '').trim().slice(0, 100);
  const city = String(req.body.city || '').trim().slice(0, 100);
  const modality = String(req.body.modality || '').trim();
  const tags = String(req.body.tags || '').trim().slice(0, 300);
  const bio = String(req.body.bio || '').trim().slice(0, 2000) || null;
  const licenseType = String(req.body.licenseType || '').trim().slice(0, 40);
  const licenseNumber = String(req.body.licenseNumber || '').trim().slice(0, 80);
  const hasLicenseData = Boolean(licenseType || licenseNumber);
  if (!name || !specialty || !city || !['Online', 'Presencial', 'Híbrido'].includes(modality)) return res.status(400).json({ error: 'Informe nome, especialidade, cidade e modalidade.' });
  if (hasLicenseData && (!licenseType || !licenseNumber)) return res.status(400).json({ error: 'Informe tipo e número do registro profissional.' });
  const initials = name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
  const data = { initials, name, specialty, city, modality, tags: tags || specialty, bio, licenseType: licenseType || null, licenseNumber: licenseNumber || null };
  const updated = await prisma.$transaction(async tx => {
    const profile = await tx.professional.update({ where: { id: req.professional.id }, data });
    await tx.user.update({ where: { id: req.user.id }, data: { name, city, specialty, modality } });
    return profile;
  });
  res.json({ id: updated.id, initials: updated.initials, name: updated.name, specialty: updated.specialty, city: updated.city, modality: updated.modality, tags: updated.tags, bio: updated.bio, licenseType: updated.licenseType, licenseNumber: updated.licenseNumber });
});
app.get('/api/profissional/estatisticas', requireProfessionalPro, async (req, res) => {
  const activityIds = (await prisma.activity.findMany({ where: { ownerId: req.user.id, format: 'standard' }, select: { id: true } })).map(activity => activity.id);
  const activityDownloads = activityIds.length ? await prisma.creditTransaction.count({ where: { kind: 'activity_download', activityId: { in: activityIds } } }) : 0;
  res.json({ profileClicks: req.professional.profileViews, activityDownloads });
});
app.get('/api/profissional/atendimentos', requireProfessionalPro, async (req, res) => {
  res.json(await prisma.appointmentService.findMany({ where: { professionalId: req.user.id }, include: { requests: { orderBy: { createdAt: 'desc' } } }, orderBy: { createdAt: 'desc' } }));
});
app.post('/api/profissional/atendimentos', requireProfessionalPro, async (req, res) => {
  const data = offeringFields(req.body);
  if (!data) return res.status(400).json({ error: 'Informe título, descrição, modalidade, duração entre 10 e 480 minutos e disponibilidade.' });
  res.status(201).json(await prisma.appointmentService.create({ data: { ...data, professionalId: req.user.id } }));
});
app.put('/api/profissional/atendimentos/:id', requireProfessionalPro, async (req, res) => {
  const data = offeringFields(req.body);
  const existing = await prisma.appointmentService.findFirst({ where: { id: req.params.id, professionalId: req.user.id } });
  if (!existing) return res.status(404).json({ error: 'Atendimento não encontrado.' });
  if (!data) return res.status(400).json({ error: 'Revise os dados do atendimento.' });
  res.json(await prisma.appointmentService.update({ where: { id: existing.id }, data }));
});
app.delete('/api/profissional/atendimentos/:id', requireProfessionalPro, async (req, res) => {
  const existing = await prisma.appointmentService.findFirst({ where: { id: req.params.id, professionalId: req.user.id } });
  if (!existing) return res.status(404).json({ error: 'Atendimento não encontrado.' });
  await prisma.appointmentService.delete({ where: { id: existing.id } });
  res.json({ message: 'Atendimento removido.' });
});
app.patch('/api/profissional/solicitacoes/:id', requireProfessionalPro, async (req, res) => {
  const status = String(req.body.status || '');
  if (!['pending', 'accepted', 'declined', 'completed'].includes(status)) return res.status(400).json({ error: 'Estado da solicitação inválido.' });
  const request = await prisma.appointmentRequest.findFirst({ where: { id: req.params.id, service: { professionalId: req.user.id } } });
  if (!request) return res.status(404).json({ error: 'Solicitação não encontrada.' });
  res.json(await prisma.appointmentRequest.update({ where: { id: request.id }, data: { status } }));
});
app.get('/api/admin/profissionais', requireAdmin, async (_req, res) => {
  res.json(await prisma.professional.findMany({ where: { userId: { not: null } }, include: { user: { select: { email: true } } }, orderBy: [{ plan: 'desc' }, { name: 'asc' }] }));
});
app.patch('/api/admin/profissionais/:id/plano', requireAdmin, async (req, res) => {
  const plan = String(req.body.plan || '');
  if (!['free', 'pro'].includes(plan)) return res.status(400).json({ error: 'Selecione o plano gratuito ou PRO.' });
  const profile = await prisma.professional.findUnique({ where: { id: req.params.id } });
  if (!profile?.userId) return res.status(404).json({ error: 'Perfil profissional não encontrado.' });
  res.json(await prisma.professional.update({ where: { id: profile.id }, data: { plan } }));
});
app.get('/api/admin/estagiarios', requireAdmin, async (_req, res) => {
  res.json(await prisma.user.findMany({ where: { role: 'intern' }, select: { id: true, name: true, email: true, city: true, active: true, createdAt: true }, orderBy: { name: 'asc' } }));
});
app.patch('/api/admin/estagiarios/:id/status', requireAdmin, async (req, res) => {
  if (typeof req.body.active !== 'boolean') return res.status(400).json({ error: 'Informe se a conta deve ficar ativa ou desativada.' });
  const intern = await prisma.user.findFirst({ where: { id: req.params.id, role: 'intern' }, select: { id: true } });
  if (!intern) return res.status(404).json({ error: 'Conta de estagiário não encontrada.' });
  res.json(await prisma.user.update({ where: { id: intern.id }, data: { active: req.body.active }, select: { id: true, active: true } }));
});
app.get('/api/informacao', async (req, res) => {
  const search = String(req.query.busca || '').trim();
  res.json(await prisma.resource.findMany(search ? { where: { OR: [{ title: { contains: search } }, { description: { contains: search } }, { topic: { contains: search } }] } } : {}));
});
function resourceFields(body) {
  const fields = ['type', 'topic', 'duration', 'title', 'description'];
  const data = Object.fromEntries(fields.map(field => [field, String(body[field] || '').trim()]));
  if (fields.some(field => !data[field]) || !['Artigo', 'Vídeo', 'Material', 'Dica'].includes(data.type)) return null;
  const url = String(body.url || '').trim();
  if (url) {
    try {
      if (!['http:', 'https:'].includes(new URL(url).protocol)) return null;
    } catch {
      return null;
    }
  }
  return { ...data, url: url || null };
}
app.get('/api/admin/conteudos', requireAdmin, async (_req, res) => {
  res.json(await prisma.resource.findMany({ orderBy: { title: 'asc' } }));
});
app.post('/api/admin/conteudos', requireAdmin, async (req, res) => {
  const data = resourceFields(req.body);
  if (!data) return res.status(400).json({ error: 'Preencha os campos do conteúdo e informe um link http ou https válido.' });
  res.status(201).json(await prisma.resource.create({ data }));
});
app.put('/api/admin/conteudos/:id', requireAdmin, async (req, res) => {
  const existing = await prisma.resource.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ error: 'Conteúdo não encontrado.' });
  const data = resourceFields(req.body);
  if (!data) return res.status(400).json({ error: 'Preencha os campos do conteúdo e informe um link http ou https válido.' });
  res.json(await prisma.resource.update({ where: { id: existing.id }, data }));
});
app.delete('/api/admin/conteudos/:id', requireAdmin, async (req, res) => {
  const existing = await prisma.resource.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ error: 'Conteúdo não encontrado.' });
  await prisma.resource.delete({ where: { id: existing.id } });
  res.json({ message: 'Conteúdo removido.' });
});
app.get('/api/comunidade', async (_req, res) => res.json(await prisma.communityGroup.findMany()));

app.post('/api/cadastro', async (req, res) => {
  const { name, email, city, password, role, acceptedTerms, specialty, modality } = req.body;
  const licenseType = String(req.body.licenseType || '').trim().slice(0, 40);
  const licenseNumber = String(req.body.licenseNumber || '').trim().slice(0, 80);
  const publicRoles = ['family', 'professional', 'intern'];
  const hasLicenseData = Boolean(licenseType || licenseNumber);
  const invalidLicense = role === 'professional' && hasLicenseData && (!licenseType || !licenseNumber);
  if (!name || !email || !city || !password || password.length < 8 || !acceptedTerms || !publicRoles.includes(role) || (role === 'professional' && (!specialty || !['Online','Presencial','Híbrido'].includes(modality))) || invalidLicense) return res.status(400).json({ error: invalidLicense ? 'Informe o tipo e o número completos do registro profissional.' : 'Preencha os campos, escolha um perfil permitido e aceite os termos da comunidade.' });
  try {
    const user = await prisma.$transaction(async tx => {
      const created = await tx.user.create({ data: { name, email: email.toLowerCase(), city, passwordHash: await bcrypt.hash(password, 12), role, acceptedTerms, credits: 1, specialty: role === 'professional' ? specialty : null, modality: role === 'professional' ? modality : null } });
      await tx.creditTransaction.create({ data: { userId: created.id, amount: 1, kind: 'signup_bonus' } });
      if (role === 'professional') {
        const initials = name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
        await tx.professional.create({ data: { userId: created.id, initials, name: created.name, specialty, city, modality, licenseType: licenseType || null, licenseNumber: licenseNumber || null, rating: 'Novo', tags: specialty } });
      }
      return created;
    });
    res.cookie('rede_session', makeSession(user), { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 7 * 24 * 60 * 60 * 1000, path: '/' });
    res.status(201).json({ id: user.id, name: user.name, role: user.role, message: 'Conta criada com sucesso.' });
  } catch (error) { res.status(error.code === 'P2002' ? 409 : 500).json({ error: error.code === 'P2002' ? 'Este e-mail já está cadastrado.' : 'Não foi possível criar sua conta.' }); }
});
app.post('/api/auth', async (req, res) => {
  const user = await prisma.user.findUnique({ where: { email: String(req.body.email || '').toLowerCase() } });
  if (user && !user.active) return res.status(403).json({ error: 'Esta conta está desativada. Entre em contato com a equipe da Rede Acolhe.' });
  if (!user || !await bcrypt.compare(req.body.password || '', user.passwordHash)) return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
  res.cookie('rede_session', makeSession(user), { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 7 * 24 * 60 * 60 * 1000, path: '/' });
  res.json({ id: user.id, name: user.name, role: user.role, message: `Bem-vindo(a), ${user.name}!` });
});
app.get('/api/me', requireUser, (req, res) => res.json(req.user));
app.get('/api/painel/admin', requireAdmin, async (_req, res) => {
  const [families, professionals, interns, activities, resources] = await Promise.all([
    prisma.user.count({ where: { role: 'family' } }), prisma.user.count({ where: { role: 'professional' } }),
    prisma.user.count({ where: { role: 'intern' } }), prisma.activity.count(), prisma.resource.count()
  ]);
  res.json({ families, professionals, interns, activities, resources });
});
app.post('/api/logout', (_req, res) => { res.clearCookie('rede_session', { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/' }); res.json({ message: 'Você saiu da sua conta.' }); });

app.get(['/','/atividades','/profissionais','/comunidade','/informacao','/cadastro','/auth','/painel','/painel/atividades','/painel/conteudos','/painel/planos','/painel/estagiarios','/painel/profissional','/painel/contribuicoes','/painel/validacoes'], (_req, res) => res.sendFile(fileURLToPath(new URL('./public/index.html', import.meta.url))));
app.use((error, _req, res, next) => {
  if (error instanceof multer.MulterError || error.message === 'Envie um arquivo PDF válido.') return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'O PDF deve ter no máximo 15 MB.' : error.message });
  next(error);
});
async function start() {
  await prisma.$connect();
  await prisma.activity.updateMany({ where: { format: 'step_by_step', status: { not: 'approved' } }, data: { status: 'approved' } });
  await prisma.activity.updateMany({ where: { format: 'standard', status: 'pending', pdfUrl: null }, data: { status: 'approved' } });
  app.listen(port, () => console.log(`Rede Acolhe em http://localhost:${port}`));
}
start().catch(error => { console.error('Não foi possível iniciar a Rede Acolhe:', error); process.exitCode = 1; });
