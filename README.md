# Voll Plan — MVP

Gestão de listas e acionamentos para discador, WhatsApp, SMS e e-mail. Esta é a **fatia vertical P0** do [Plano funcional v2.2](docs/): importar mailing → público (todos ou lista filtrada) → jornada e estratégia → campanha → motor de execução com conector simulado → operação, elegibilidade, tentativas e indicadores.

## Stack

| Camada | Tecnologia |
|---|---|
| Front-end | React 19 + TypeScript + Vite, TanStack Query/Table, React Hook Form + Zod, Radix UI, Tailwind 4 |
| API | Fastify 5 + TypeScript, Zod, `pg` com SQL explícito |
| Motor | Worker Node (mesmo código da API) com outbox, `FOR UPDATE SKIP LOCKED` e webhooks idempotentes |
| Banco | PostgreSQL 16 |
| Contratos | `packages/shared` (enums, rótulos pt-BR e schemas Zod usados pelos dois lados) e [`docs/API.md`](docs/API.md) |

## Como rodar

Requisitos: Node 20+ e Docker (ou um PostgreSQL 16 local).

```bash
cp .env.example .env
npm install
npm run db:up        # Postgres via docker compose (cria voll_connect e voll_connect_test)
npm run db:migrate
npm run db:seed      # organização, usuários, tabulações, conexões simuladas, jornadas, estratégias e mailing de exemplo
npm run dev          # API :3333 + worker + web :5173
```

Acesse http://localhost:5173. **Não há tela de login**: com `AUTH_DISABLED=true` (padrão do `.env.example`) o app abre direto como Administrador, e o menu do usuário permite **ver como** Gestor, Supervisor, Operador ou Analista. Para reativar o login, defina `AUTH_DISABLED=false` (usuários do seed: `admin@`, `gestor@`, `supervisor@`, `operador@`, `analista@voll.local`, senha `Voll@2026`). Em `NODE_ENV=production` o login é sempre exigido.

Para ver o motor funcionando fora do horário comercial, crie uma campanha com a estratégia **Demonstração 24x7**.

## Testes

```bash
npm test             # 30 testes de API/motor contra Postgres real (voll_connect_test)
npm run typecheck
npm run build
npm run test:e2e     # Playwright; requer API, worker e web rodando (npm run dev)
```

Os testes do motor cobrem os critérios de aceite do plano (AC01–AC08, AC12, AC24, AC25, OP01, CT01, CS01/CS02, OB03, §26.5). O mapa critério → teste está em [`apps/api/README.md`](apps/api/README.md).

## Gateway de voz

O antigo `voice-app` (Voll Connect) vive em `apps/voice-gateway`, com o serviço Python de AMD/transcrição em `services/whisper`. O Voll Plan pede a chamada com `POST /v1/calls` e recebe o desfecho no webhook `/api/connectors/:id/events`; os dois lados validam o mesmo contrato, gerado em `packages/shared/contracts` (`npm run contracts`).

```bash
cp apps/voice-gateway/.env-example apps/voice-gateway/.env   # chaves OpenAI/ElevenLabs, Drachtio, FreeSWITCH
npm run voice:up        # Drachtio + FreeSWITCH + whisper (docker compose --profile voice)
npm run dev:gateway
```

Para a conexão "Discador IA" do seed ligar de verdade, defina `VOICE_APP_BASE_URL` e `VOICE_APP_CALLER_ID` no `.env` da raiz antes do `db:seed`. Depois, em **Canais > Agente de voz**, cadastre o roteiro, a voz e os caller IDs e clique em **Publicar**: as chamadas só saem com a versão publicada. Chamadas ao vivo, histórico, gravações e custo de IA ficam em **Telefonia**. Em produção, defina `API_AUTH_TOKEN` no gateway e o mesmo token na conexão. Detalhes e próximas fases em [docs/consolidacao-voll-plan-voice-gateway.md](docs/consolidacao-voll-plan-voice-gateway.md).

## Estrutura

```
apps/api       API Fastify, worker do motor, migrações SQL, seed e testes
apps/voice-gateway  gateway de voz (FreeSWITCH + Drachtio + agente de IA), Node CommonJS
services/whisper    AMD, transcrição e biometria vocal (Python)
apps/web       SPA React (assistente Preparar campanha, operação, contatos, catálogo, controle central)
packages/shared contratos compartilhados
docs/API.md    contrato HTTP entre front e back
```

## Fora desta entrega

Retorno agendado, Central de decisão (A/B, otimização, conciliação de faturas), observabilidade avançada, visualizações salvas, conectores reais (o contrato `connectors/adapter.ts` está pronto para plugá-los), prompt de regras em linguagem natural nas listas e calendário com faixas por dia.

## Modo PME (`010-pme-onboarding-readiness`)

- **Onboarding em <10 minutos (`/api/v1/pme/templates`, `/api/v1/pme/campaigns/quick-start`)**: 4 templates prontos (*Confirmar Consulta*, *Qualificar Lead*, *Cobrança Amigável*, *Reativar Base*), sanitização automática de telefones brasileiros (`+55`), calendário comercial padrão Brasil (Procon/Anatel) e vinculação silenciosa ao tronco `GLOBAL_DEFAULT`.
- **Linguagem 100% de negócio no Modo Básico**: glossário centralizado em `apps/web/src/lib/basic-terminology.ts` (*Lista de Contatos*, *Linha Telefônica*, *Velocidade de Disparo*, *Pendentes de Confirmação*).
- **Vitrine Pública `/webrtc-demo` (`/api/public/webrtc/demo-session`)**: 1 clique anônimo com token efêmero, rate limit 3 sessões/dia por IP, cap rígido de 2 min no `voice-gateway` e fallback de áudio gravado.
- **Integrações Plug-and-Play**: webhook de entrada Speed-to-Lead (`POST /api/v1/webhooks/campaigns/:campaignId/leads`), webhook pós-chamada/WhatsApp assinado com HMAC (`X-Voll-Signature`) e receitas copiáveis (RD Station, Kommo, Pipedrive, Bitrix24, HubSpot, Google Sheets, n8n/Make).
- **Planos Pré-Pagos em R$ (Stripe) & Agência Multi-Tenant**: serviço Stripe portado da infraestrutura `monitor` (`apps/api/src/services/stripe-billing.ts`), controle de cota pré-paga em `engine/reserve.ts` com pausa automática em 100% (sem derrubar chamadas em curso) e hierarquia pai-filho (`/api/v1/agency/workspaces`) com pool central e BYOK opcional.

## Pipeline Modular de Voz Open Source (`011-modular-voice-pipeline`)

- **Motor `stsEngine: 'pipeline'` (`apps/voice-gateway/media/pipeline/`)**: seleção independente de **STT** (`whisper_local`, `whisper_live`, `deepgram`, `openai_compatible`), **LLM** (`openai`, `ollama`, `vllm`, `gemini`, `groq`, `openai_compatible`) e **TTS** (`kokoro`, `piper`, `elevenlabs`, `openai_compatible`), com streaming frase-a-frase (`SentenceChunker`), *barge-in* determinístico (< 300 ms), *tool calling* e telemetria por turno (`ModularTurnMetrics`) + custo zero de API externa para componentes open source (`aiCostTracker`).
- **Microserviço TTS Open Source (`services/tts`, porta `8880`)**: integrado ao `docker-compose.yml` sob `profiles: ["voice"]`, com **Kokoro-82M PT-BR** (`pf_dora`, `pm_alex`, Apache 2.0) e **Piper PT-BR**, expondo `/healthz`, `/v1/voices` e `/v1/audio/speech` (OpenAI-compatible).
- **Canal & Agente Padrão Exemplo**: provisionados de forma idempotente com **Whisper Local + Kokoro-82M (`pf_dora`) + OpenAI `gpt-4o-mini`** (`Canal Modular Exemplo · Whisper + Kokoro-82M + GPT-4o mini` / `pipeline-whisper-kokoro-4omini`), prontos para teste imediato em `/canais` e `/webrtc-demo`.
