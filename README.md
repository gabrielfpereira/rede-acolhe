# Rede Acolhe

Aplicação Node.js + Express, Prisma ORM e SQLite.

## Desenvolvimento

1. Copie `.env.example` para `.env` e configure `SESSION_SECRET` com um valor aleatório forte.
2. Rode `npm install`.
3. Rode `npm run db:push` e `npm run db:seed`.
4. Rode `npm run dev` e acesse `http://localhost:3000`.

## Publicação no Coolify

O repositório inclui `Dockerfile` e `docker-compose.yml`. O Compose mantém o banco SQLite em `/data` e os PDFs enviados em `/app/public/uploads`, em volumes persistentes. Ao iniciar o container, o schema é aplicado com `prisma db push` antes do Express iniciar.

1. Envie estes arquivos ao GitHub: `Dockerfile`, `docker-compose.yml` e `.dockerignore`.
2. No Coolify, crie uma **Application** conectada ao repositório GitHub, escolha o build pack **Docker Compose** e a branch desejada. Use o arquivo `docker-compose.yml` (não crie um serviço Compose vazio; ele não acompanha pushes do GitHub).
3. Nas variáveis de ambiente do recurso, defina `SESSION_SECRET` com um segredo aleatório de pelo menos 32 caracteres. Gere um com `openssl rand -hex 32`. Não o salve no GitHub.
4. Aponte o DNS do domínio para o IP da VPS. Em **Domains**, associe o domínio ao serviço `rede-acolhe` na porta interna `3000`. Com o proxy do Coolify ativo, ele encaminha o tráfego HTTPS pela porta 443 para a aplicação e gerencia o certificado.
5. Faça o primeiro deploy. Confirme nos logs que `prisma db push` terminou e que o Express iniciou na porta `3000`.
6. Em **Advanced > Deployment > Auto deploy**, escolha **Deploy on push (webhooks)**. Depois disso, novos pushes na branch configurada iniciam um novo deploy; os volumes SQLite e uploads permanecem fora da imagem.

Depois do primeiro deploy, crie a conta de administrador pelo terminal do container no Coolify (não pelo cadastro público):

```bash
export ADMIN_NAME='Nome do administrador'
export ADMIN_EMAIL='admin@seudominio.com'
read -s ADMIN_PASSWORD; export ADMIN_PASSWORD; echo
npm run admin:create
unset ADMIN_NAME ADMIN_EMAIL ADMIN_PASSWORD
```

Digite uma senha forte quando o comando `read` aguardar a entrada. A senha não aparece na tela nem precisa ser salva nas variáveis persistentes do recurso.

Não remova os volumes `rede_acolhe_data` e `rede_acolhe_uploads` ao recriar o serviço. Eles guardam os dados reais da aplicação. Configure backups desses volumes na VPS.

Cadastro público aceita somente os perfis família (`family`), profissional (`professional`) e estagiário (`intern`). O servidor também valida essa lista; o campo de perfil enviado pelo navegador não pode criar um administrador.

## Provisionar administrador

Administradores são adicionados pela equipe via comando local, nunca pela página pública. Depois de configurar o banco, defina temporariamente `ADMIN_NAME`, `ADMIN_EMAIL` e `ADMIN_PASSWORD` no ambiente do terminal. A senha deve ter pelo menos 12 caracteres. Execute `npm run admin:create` e remova as variáveis do ambiente ao terminar. O script atualiza a conta de mesmo e-mail para o perfil administrativo, se ela já existir.

As sessões usam cookie `HttpOnly`, `SameSite=Lax` e validade de sete dias. Em produção, configure `NODE_ENV=production`, HTTPS e um `SESSION_SECRET` forte.

## Painel profissional

O painel profissional oferece as abas de visão geral, gerenciamento de atividades e atendimentos. Atividades enviadas por profissionais aceitam um PDF de até 15 MB e só podem ser editadas ou excluídas pela pessoa que as cadastrou. Os envios ficam pendentes até a validação de um estagiário.

Na aba de atendimentos, o profissional cadastra modalidade, duração, valor opcional e horários disponíveis. Famílias podem enviar solicitações pela página de profissionais; nome e contato enviados aparecem somente no painel do profissional responsável.

## Planos profissionais

Todo perfil profissional começa no plano gratuito e aparece na busca. A página pública permite consultar as informações básicas; os perfis PRO aparecem primeiro e recebem o selo PRO. O plano PRO libera o gerenciamento de atendimentos e mostra métricas de cliques no perfil e downloads das atividades publicadas. A equipe ativa ou encerra o PRO em **Planos profissionais** no painel administrativo; não há cobrança automática integrada.

## Atividades passo a passo

Depois de entrar como administrador, acesse **Gerenciar atividades passo a passo** no painel. O formulário inclui os mesmos dados básicos das atividades e um editor de texto simples para instruções, uma etapa por linha. Essas atividades aparecem na lista pública com um roteiro numerado. Só a API administrativa permite criar, editar ou excluir esse formato; as rotas conferem o perfil `admin` no servidor.

## Créditos e validação de atividades

- Cada novo cadastro recebe 1 crédito.
- Atividades passo a passo são de livre acesso e não consomem créditos.
- Atividades com PDF só podem ser baixadas por pessoas autenticadas com saldo disponível. Cada download aprovado consome 1 crédito.
- Pessoas dos perfis família, profissional e estagiário podem enviar atividades em PDF. O envio fica pendente e não aparece no catálogo público até a aprovação.
- Estagiários revisam os envios na aba **Validações**. Uma atividade aprovada passa a fazer parte do catálogo e concede 1 crédito a quem enviou. Envios rejeitados não concedem créditos; a observação da revisão fica disponível para a pessoa autora.
- A pessoa autora pode editar e reenviar a própria atividade. O envio volta para validação, e cada atividade concede crédito no máximo uma vez.
- O saldo e o histórico de créditos são mantidos no banco; downloads e créditos recebidos por aprovação ficam registrados para evitar cobranças ou recompensas duplicadas.
