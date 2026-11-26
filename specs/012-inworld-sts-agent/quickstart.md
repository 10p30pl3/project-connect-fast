# Quickstart & Guia de Validação — Inworld STS e Cartesia

**Feature**: `012-inworld-sts-agent` | **Date**: 2026-11-25

Este roteiro valida de ponta a ponta os novos motores de voz **Inworld STS** (`stsEngine: 'inworld'`) e **Cartesia** (`stsEngine: 'cartesia'`, nos modos Direto e Agente Gerenciado) sem regressão nos motores existentes.

---

## 1. Pré-requisitos

- Node.js 20+ e dependências do monorepo instaladas (`npm install`).
- Credenciais de teste configuradas (no ambiente `.env` ou diretamente por agente na interface):
  - **Inworld AI**: `INWORLD_API_KEY` (chave Base64 / credencial do Portal Inworld).
  - **Cartesia**: `CARTESIA_API_KEY` e opcionalmente `CARTESIA_API_VERSION=2026-08-14` (e `CARTESIA_AGENT_ID` caso valide o modo Agente Gerenciado).
  - **LLM para modo Cartesia Direto**: `OPENAI_API_KEY` (ou provedor compatível configurado em `cartesiaConfig.llmProvider`).

Consulte os contratos e modelos em [contracts/api-contracts.md](contracts/api-contracts.md) e [data-model.md](data-model.md).

---

## 2. Verificações Automatizadas (Quality Gates)

Execute a partir da raiz do repositório após a implementação:

```bash
# 1. Regenerar e validar contratos compartilhados (Princípio I)
npm run contracts -w @voll/shared

# 2. Verificação de tipos TypeScript (@voll/shared, @voll/api, @voll/web)
npm run typecheck

# 3. Verificação de sintaxe e testes do gateway de voz
npm run check:gateway
node --test apps/voice-gateway/test/inworld-cartesia-bridges.test.js
node --test apps/voice-gateway/test/*.test.js

# 4. Suíte de testes da API / workspace
npm test
```

**Critério esperado**: todos os comandos acima finalizam com código `0`, validando schemas Zod/AJV, mascaramento de chaves (`inworldConfig.apiKey`, `cartesiaConfig.apiKey`, `cartesiaConfig.llmApiKey`), *barge-in*, *tool calling* (`transferHuman`, `spam`) e limites `maxDurationSec` / `maxConcurrentCalls`.

---

## 3. Cenários de Validação Ponta a Ponta

### Cenário 1 — Inworld STS: Cadastro, Saúde, Prévia e Chamada em Tempo Real
1. Em **Agentes de Voz**, criar agente selecionando motor **`Inworld STS (Realtime)`**.
2. Validar que a interface está em português do Brasil sem textos explicativos soltos no corpo (apenas tooltips `(?)`).
3. Selecionar modelo conversacional (`openai/gpt-4o-mini`), voz (`Clive`), modelo de síntese (`inworld-tts-2`), velocidade (`1.0`), `VAD Semântico`, e informar credencial (ou usar credencial do ambiente).
4. Acionar **Testar conectividade** e **Ouvir prévia**: confirmar retorno `ok: true` e áudio audível em PT-BR.
5. Salvar, reabrir o agente e confirmar que `apiKey` retorna somente como mascarada (`••••XXXX`).
6. Vincular o agente a um canal WebRTC (ou ramal SIP) e iniciar chamada de teste:
   - Confirmar reprodução automática da saudação inicial;
   - Conversar por 3 turnos em PT-BR verificando fluidez (meta SC-001: TTFA ≤ 1,0 s p50);
   - Interromper o agente no meio de uma frase longa e confirmar corte imediato (meta SC-002: < 300 ms);
   - Solicitar atendimento humano e validar acionamento de `transferHuman`;
   - Abrir **Monitor em Tempo Real** durante a ligação e conferir posteriormente gravação, transcrição, `hangupReason` e extrato de custo em `provider=inworld` no histórico/billing.

### Cenário 2 — Cartesia: Modo Direto (`Ink + LLM + Sonic`) e Modo Agente Gerenciado (`agentId`)
1. Em **Agentes de Voz**, criar agente selecionando motor **`Cartesia (Line / Sonic + Ink)`** no modo **Configuração Direta na Plataforma**.
2. Selecionar voz Cartesia, modelo `sonic-3.6`, STT `ink-2`, idioma `pt`, LLM `openai / gpt-4o-mini` e saudação inicial.
3. Acionar **Testar conectividade** (validando auth + Sonic + Ink + LLM) e **Ouvir prévia**; confirmar áudio em português.
4. Repetir o ciclo de chamada do Cenário 1 (saudação, diálogo PT-BR, *barge-in*, ação operacional, monitor e custo em `provider=cartesia`).
5. Opcionalmente, criar ou alternar para o modo **Agente Gerenciado Cartesia (`ID do Agente`)**: testar conectividade com um ID válido (`ok: true`) e com um ID inválido (deve acusar diagnóstico claro `agent_not_found` sem vazar credencial), validar chamada com ID válido.

### Cenário 3 — Segurança, Limites e Zero Regressão
1. Configurar um agente de teste com `maxDurationSec: 30` e confirmar corte automático aos 30 s com liberação imediata de mídia e sessão no provedor.
2. Manter chamadas simultâneas ou sequenciais em canais `OpenAI`, `ElevenLabs STS` e `Pipeline Modular` no mesmo workspace enquanto opera `Inworld STS` e `Cartesia`: confirmar zero regressão.
3. Editar um agente `Inworld STS` ou `Cartesia` com uma chamada ativa em curso e confirmar que a chamada em andamento conclui com a configuração anterior, aplicando as mudanças apenas à próxima chamada.
