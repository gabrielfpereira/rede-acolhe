import bcrypt from 'bcryptjs';
import { PrismaClient } from './generated/client-intern-accounts/index.js';

const prisma = new PrismaClient();
const { ADMIN_NAME, ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
if (!ADMIN_NAME || !ADMIN_EMAIL || !ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) {
  console.error('Defina ADMIN_NAME, ADMIN_EMAIL e ADMIN_PASSWORD (mínimo de 12 caracteres) antes de provisionar.');
  process.exitCode = 1;
} else {
  const email = ADMIN_EMAIL.trim().toLowerCase();
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 12);
  await prisma.user.upsert({
    where: { email },
    update: { name: ADMIN_NAME.trim(), passwordHash, role: 'admin' },
    create: { name: ADMIN_NAME.trim(), email, passwordHash, role: 'admin', acceptedTerms: true }
  });
  console.log(`Conta administrativa provisionada para ${email}.`);
}
await prisma.$disconnect();
