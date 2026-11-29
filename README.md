# Progresso Gang - Chat

Chat criado para reunir amigos em uma comunidade privada, com identidade visual construtivista brasileira em vermelho, carvao e tons de papel.

## Recursos

- Canal de texto **#geral**, independente de chamadas, com historico salvo no banco configurado.
- Conversa lateral propria para cada canal de voz, separada do #geral.
- Imagens PNG/JPG/WebP e GIFs animados, com pre-visualizacao, ampliacao e pausa de animacao.
- Dois canais de voz separados: **Geral** e **Jogatina**.
- Microfone, camera e compartilhamento de tela com audio quando permitido pelo navegador.
- Conversa de texto enquanto a chamada continua conectada.
- Destaque alternavel entre cameras ligadas e transmissoes ativas, grade e tela cheia.
- Supressao de ruido nativa com opcao salva no navegador.
- Silenciamento local por amigo, separado para voz e audio da transmissao.
- Contas com senha (Argon2id), convites de uso unico, administradores e painel para editar site e canais.
- Interface em portugues, adaptada para computador e celular.
- Acesso privado com Tailscale e atalho de abertura no Windows.
- **Conexões**: amizades (por nome de usuário, identificador ou perfil), solicitações, bloqueio, denúncia e status (disponível, ausente, ocupado, invisível).
- Mensagens diretas em tempo real, com anexos, emojis, respostas, edição, exclusão, indicador de digitação, "visto" e conversas silenciáveis.
- Chamadas privadas de voz e vídeo com janela flutuante, compartilhamento de tela (tela, janela ou aba, com áudio quando o navegador permite) e reconexão.

### Conexões e privacidade

- As conversas privadas usam o canal interno `dm:<id>`; as rotas dos canais, as mensagens fixadas e as permissões de administrador não as alcançam. Anexos privados só são entregues aos dois participantes.
- As chamadas usam salas LiveKit exclusivas (`dm-call-*`). Só os dois participantes recebem acesso, e a sala é apagada ao encerrar. Nada é gravado.
- Cada pessoa escolhe quem pode enviar solicitações, mensagens e chamadas. Denúncias chegam ao painel de administração somente com o que quem denunciou decidiu enviar.
- Eventos em tempo real usam `GET /api/events` (SSE). Se o canal cair, o site volta a sincronizar por consulta periódica.
- No PostgreSQL, a migração `supabase/migrations/20261129120000_private_connections.sql` é necessária. Sem ela, o restante do chat funciona e as Conexões mostram um aviso.
- Notificações do sistema exigem permissão do navegador. No iPhone, só funcionam com o site adicionado à Tela de Início (iOS 16.4+). O compartilhamento de tela não é oferecido pelos navegadores de celular.

## Estrutura

- `client/`: React, TypeScript, Vite e componentes LiveKit.
- `server/`: API Fastify, emissao de acessos LiveKit e historico no PostgreSQL do Supabase ou SQLite de desenvolvimento.
- `deploy/`: preparacao para VPS Linux, ainda sem publicacao automatica; veja `deploy/README.md`.
- `scripts/abrir-chat.cjs`: iniciador manual para Windows.
- `COMO-ABRIR.md`: guia de uso no PC que hospeda o projeto.

## Preparar o ambiente

Requer Node.js 22.5 ou superior (usa `node:sqlite`). O projeto foi testado no Windows com Node.js 26, npm e LiveKit Server. A hospedagem privada tambem usa Tailscale.

1. Instale as dependencias:

   ```powershell
   cd client
   npm ci
   cd ../server
   npm ci
   ```

2. Copie `server/.env.example` para `server/.env` e configure o endereco e as chaves do seu LiveKit.
3. Para o servidor LiveKit, use `server/livekit.example.yaml` como referencia. O arquivo real e suas chaves ficam apenas no seu PC. As chaves devem corresponder as definidas no `.env`.
4. Inicie o LiveKit com sua configuracao. Para a instalacao atual do iniciador Windows, o executavel fica em `C:\livekit\livekit-server.exe` e a configuracao privada em `server/livekit.tailscale.yaml`.
5. Em terminais separados, inicie a API e o site:

   ```powershell
   # Na pasta server
   npm start
   ```

   ```powershell
   # Na pasta client
   npm run dev
   ```

6. Abra `http://localhost:5173`.

## Acesso privado e iniciador

Com o Tailscale conectado, `node scripts/abrir-chat.cjs` inicia os servicos necessarios e abre o endereco HTTPS privado da maquina. O iniciador pressupoe as dependencias e a configuracao local acima. O acesso de outros PCs depende de autorizacao na sua rede Tailscale.

O nome privado da maquina e passado pelo iniciador para o Vite na variavel `PG_CHAT_HOST`; nao precisa ser publicado no codigo.

## Audio da transmissao

No Chrome ou Edge, escolha uma aba e marque **Compartilhar audio da aba**. O site informa se existe uma faixa de audio compartilhada. A disponibilidade de audio de janela ou sistema depende do navegador.

O Firefox transmite a imagem e o microfone, mas nao oferece captura nativa do audio da tela pelo `getDisplayMedia` ([acompanhamento da Mozilla](https://bugzilla.mozilla.org/show_bug.cgi?id=1541425)). Quem assiste pode continuar usando Firefox; a limitacao esta no navegador de quem compartilha.

## Verificacoes

```powershell
# Na pasta client
npm run build
npm run lint
npm test

# Na pasta server
npm test
```

Os testes do servidor usam bancos isolados e nao escrevem na conversa da comunidade.

A [politica de seguranca](SECURITY.md) orienta relatos privados. O
[roteiro de testes com Trail of Bits Skills e Strix](docs/security-testing.md)
explica a revisao e o laboratorio descartavel com dados ficticios.

Para verificar segredos, instale o [Gitleaks oficial](https://github.com/gitleaks/gitleaks) e execute `node scripts/check-secrets.cjs` na raiz. Ative a verificacao antes de cada commit com `git config core.hooksPath .githooks`. O GitHub Actions tambem verifica o historico ao receber commits e pull requests.

## Dados locais

Quando `PG_CHAT_DATABASE=postgres`, o historico e os anexos ficam no PostgreSQL do Supabase; `server/data/chat.sqlite` e apenas a alternativa local e pode estar desatualizado. Credenciais, bancos, registros, dependencias e builds sao ignorados pelo Git. Cada pessoa entra com sua propria conta. A conta proprietaria e ativada pelo link de configuracao gerado em `server/data/owner-setup.json` (aberto automaticamente pelo iniciador); os demais entram por convites gerados no painel de administracao. A rede Tailscale continua sendo a primeira barreira de acesso no modo privado.

As pastas duplicadas de tentativas antigas de criacao do projeto continuam preservadas no PC e ficam fora do repositorio.
