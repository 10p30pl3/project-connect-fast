# Feature Specification: Pipeline Modular de Voz (Open Source, Alta Performance e Baixo Custo)

**Feature Branch**: `011-modular-voice-pipeline`

**Created**: 2026-11-23

**Status**: Draft

**Input**: User description: "o implementation plan atual, com foco em performance (equivalente aos modelos de nuvem) e baixo custo (modelos open source) — além dos canais/motores que já existem, permitir criar novos canais e agentes modulares onde reconhecimento de fala (STT), raciocínio (LLM) e síntese de voz (TTS) são escolhidos separadamente, priorizando opções open source para português do Brasil, e incluir um canal e agente padrão exemplo pré-configurados com Whisper local, Kokoro-82M e OpenAI gpt-4o-mini."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Operar Canal e Agente Modular Exemplo Pronto para Uso (Priority: P1)

Um gestor ou operador abre a plataforma pela primeira vez (ou em um novo workspace) e encontra, além dos canais já existentes, um canal de voz modular de exemplo já configurado com reconhecimento de fala local (Whisper), raciocínio compacto (GPT-4o mini) e síntese de voz open source em português do Brasil (Kokoro-82M), pronto para receber uma chamada de teste e demonstrar conversação fluida com custo drasticamente reduzido.

**Why this priority**: Permite validar imediatamente a viabilidade de performance conversacional (latência percebida equivalente aos modelos de nuvem) e a economia operacional do stack híbrido/open source sem exigir configuração manual prévia.

**Independent Test**: Pode ser testado de forma independente iniciando uma chamada de voz de teste no canal padrão exemplo em português do Brasil, verificando transcrição precisa, resposta falada natural com voz brasileira, interrupção imediata (*barge-in*) e registro de latência e custo por turno.

**Acceptance Scenarios**:

1. **Given** um workspace provisionado com os recursos padrão da plataforma, **When** o operador acessa a lista de canais, **Then** visualiza o canal modular exemplo (Whisper Local + Kokoro-82M + GPT-4o mini) ativo e claramente identificado com o resumo de seus três componentes, sem remover ou alterar nenhum canal existente.
2. **Given** uma chamada ativa no canal modular exemplo, **When** o interlocutor fala uma frase em português do Brasil e faz pausa natural, **Then** o agente compreende a fala, começa a responder em áudio com voz natural em português do Brasil em tempo conversacional equivalente ao de modelos Speech-to-Speech em nuvem, sem travamentos perceptíveis.
3. **Given** o agente falando uma resposta longa durante a chamada, **When** o interlocutor interrompe falando por cima (*barge-in*), **Then** o áudio do agente é interrompido imediatamente e o sistema passa a escutar e processar a nova fala sem misturar a resposta anterior.

---

### User Story 2 - Montar Agentes e Canais com Escolha Independente de STT, LLM e TTS (Priority: P1)

Um administrador cria um novo agente de voz (e opcionalmente um novo canal vinculado a ele) no modo Pipeline Modular, escolhendo de forma independente qual provedor usar para Reconhecimento de Fala (STT), qual provedor usar para Inteligência/Raciocínio (LLM) e qual provedor usar para Síntese de Voz (TTS) — podendo combinar modelos open source auto-hospedados (custo marginal próximo de zero) com provedores em nuvem conforme a necessidade de cada operação.

**Why this priority**: É o núcleo da proposta de valor: eliminar dependência de fornecedor único (*vendor lock-in*), habilitar stacks 100% open source ou híbridos sob medida e otimizar o equilíbrio entre custo por minuto e qualidade de atendimento.

**Independent Test**: Pode ser testado criando um novo agente modular com uma combinação personalizada (por exemplo, Whisper local + LLM open source local + Kokoro-82M ou Piper), testando a prévia de voz em português do Brasil, vinculando-o a um novo canal e realizando uma chamada completa.

**Acceptance Scenarios**:

1. **Given** o administrador no cadastro de agentes de voz, **When** seleciona o motor "Pipeline Modular (Open Source / Personalizado)", **Then** a interface apresenta três blocos independentes de seleção (Reconhecimento de Fala, Modelo de Linguagem e Síntese de Voz) com orientações exclusivamente em tooltips de ajuda `(?)`, mantendo os motores Speech-to-Speech existentes intactos.
2. **Given** o administrador configurando um agente modular, **When** escolhe opções open source (como Whisper local ou streaming, LLM auto-hospedado e Kokoro-82M ou Piper em português do Brasil) ou provedores em nuvem opcionais (como Deepgram, OpenAI, Gemini, Groq ou ElevenLabs), **Then** pode salvar e aplicar cada combinação sem precisar alterar código ou reiniciar o serviço.
3. **Given** um agente modular salvo com credenciais externas em qualquer camada, **When** qualquer usuário reabre a configuração do agente, **Then** todas as chaves de acesso permanecem ocultas/mascaradas e somente o workspace proprietário pode visualizar ou editar aquele agente.
4. **Given** o administrador escolhendo uma voz na camada de Síntese de Voz, **When** aciona a prévia de áudio, **Then** ouve uma amostra curta em português do Brasil gerada pelo provedor e voz selecionados (incluindo vozes open source como Kokoro-82M e Piper).

---

### User Story 3 - Performance Conversacional Equivalente à Nuvem com Execução de Ações (Priority: P2)

Durante uma ligação real (atendimento receptivo, cobrança, qualificação ou demonstração), o pipeline modular entrega respostas rápidas por meio de processamento contínuo em fluxo (enviando cada frase gerada para síntese assim que pronta, sem aguardar o texto completo) e executa ações operacionais do agente (como transferência para humano ou classificação de chamada) de forma equivalente aos agentes em nuvem.

**Why this priority**: Modelos open source só substituem provedores proprietários em produção se a experiência percebida pelo cliente final (fluidez, naturalidade em português do Brasil e execução de ações) for equivalente à dos modelos de nuvem.

**Independent Test**: Pode ser testado executando um roteiro conversacional multi-turno que inclui uma resposta com múltiplas frases e um pedido explícito de transferência para atendente humano, medindo o tempo até o início da fala do agente e confirmando a execução da ação configurada.

**Acceptance Scenarios**:

1. **Given** uma pergunta que exige uma resposta de 2 ou mais frases, **When** o modelo de linguagem inicia a geração do texto, **Then** a primeira frase é sintetizada e reproduzida ao interlocutor enquanto as frases seguintes ainda estão sendo geradas, evitando silêncio prolongado.
2. **Given** um agente modular com ações configuradas (como transferir para atendente humano ou encerrar chamada indesejada), **When** o interlocutor solicita atendimento humano, **Then** o agente executa a ação correspondente com o mesmo comportamento dos agentes Speech-to-Speech existentes.
3. **Given** uma chamada em andamento que atinge o limite máximo de duração configurado ou quando o workspace atinge o limite de chamadas simultâneas, **When** o limite é alcançado, **Then** o sistema encerra ou rejeita a sessão de forma determinística e libera imediatamente todos os recursos de reconhecimento, raciocínio e síntese.

---

### User Story 4 - Visibilidade de Latência por Etapa e Economia de Custo por Chamada (Priority: P2)

Um supervisor analisa o histórico e a observabilidade de chamadas realizadas por canais modulares e compara a latência de cada etapa (reconhecimento, raciocínio e síntese) e o custo por minuto em relação aos canais Speech-to-Speech em nuvem, comprovando objetivamente a equivalência de performance e a redução de custos.

**Why this priority**: A adoção de modelos open source em escala exige evidência mensurável de que a latência por turno está dentro da meta e que o custo operacional realmente caiu.

**Independent Test**: Pode ser testado completando chamadas em um canal modular e verificando nos registros da chamada a presença das métricas de latência segmentadas por etapa (STT, LLM, TTS e tempo total até o primeiro áudio) e o custo contabilizado por componente.

**Acceptance Scenarios**:

1. **Given** uma chamada concluída em um canal modular, **When** o supervisor consulta o histórico ou telemetria da chamada, **Then** visualiza a latência média e por turno discriminada por etapa (reconhecimento, raciocínio, síntese e tempo total de resposta) associada ao identificador da chamada.
2. **Given** componentes auto-hospedados/open source em uso (como Whisper local e Kokoro-82M), **When** o custo da chamada é contabilizado, **Then** componentes locais registram custo direto de API externa igual a zero e componentes em nuvem (como GPT-4o mini) contabilizam apenas os tokens consumidos, permitindo comparar o custo total por minuto com canais S2S proprietários.
3. **Given** um administrador validando a prontidão de um agente modular antes de colocá-lo em campanha, **When** executa o teste de conectividade/saúde do agente, **Then** o sistema verifica individualmente a disponibilidade das três camadas (STT, LLM e TTS) e informa com clareza qual camada respondeu e sua latência.

---

### Edge Cases

- **Indisponibilidade de um componente local (STT ou TTS fora do ar):** se o serviço de reconhecimento ou síntese open source estiver indisponível ou responder com timeout, o sistema deve reportar falha clara no teste de saúde e encerrar a chamada de forma limpa (com motivo estruturado), sem travar recursos nem derrubar chamadas em outros canais.
- **Interrupção rápida consecutiva (*barge-in* em rajada):** se o interlocutor interromper duas vezes seguidas em menos de 1 segundo, respostas antigas ainda em processamento ou na fila de síntese devem ser descartadas por completo e nunca reproduzidas fora de ordem.
- **Ruído de fundo ou silêncio prolongado:** áudio sem fala inteligível (ruído de linha ou silêncio) não deve disparar chamadas desnecessárias ao modelo de linguagem nem gerar respostas alucinadas.
- **Troca de provedor em agente existente:** alterar o provedor de STT, LLM ou TTS de um agente modular já vinculado a canais deve valer para novas chamadas sem interromper chamadas já em curso.
- **Isolamento de recursos auxiliares:** falhas na gravação de chamada ou redação de dados sensíveis não devem bloquear nem interromper o fluxo de áudio em tempo real do pipeline modular.
- **Preservação do canal padrão exemplo:** caso o administrador exclua manualmente o canal modular exemplo, o sistema não deve recriá-lo contra a vontade do usuário em reinicializações rotineiras (comportamento idempotente).
- **Textos com números, moedas e abreviações em PT-BR:** valores em reais (ex.: "R$ 150,00"), datas, CPF/CNPJ e siglas devem ser lidos de forma compreensível em português do Brasil pela camada de síntese.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: O sistema MUST suportar um novo tipo de motor de agente de voz (**Pipeline Modular**) que conviva lado a lado com os motores Speech-to-Speech existentes sem alterar seu funcionamento ou contratos.
- **FR-002**: O sistema MUST permitir configurar de forma independente os três componentes do pipeline modular por agente:
  - **Reconhecimento de Fala (STT):** opções open source (Whisper local e streaming em tempo real) e opções em nuvem (Deepgram e provedores compatíveis com protocolo padrão).
  - **Modelo de Linguagem (LLM):** opções open source auto-hospedadas (como servidores locais compatíveis) e opções em nuvem (como OpenAI, Gemini, Groq e compatíveis).
  - **Síntese de Voz (TTS):** opções open source com suporte a português do Brasil (Kokoro-82M e Piper) e opções em nuvem (como ElevenLabs e provedores compatíveis).
- **FR-003**: O sistema MUST provisionar de forma idempotente um **agente modular exemplo** e um **canal padrão exemplo** pré-configurados com **Whisper local (STT) + OpenAI `gpt-4o-mini` (LLM) + Kokoro-82M em português do Brasil (TTS)**, prontos para teste sem configuração manual adicional.
- **FR-004**: O sistema MUST oferecer um atalho de preenchimento rápido ("preset exemplo") na interface de criação de agentes modulares para pré-preencher a combinação Whisper Local + Kokoro-82M + GPT-4o mini com um clique.
- **FR-005**: O sistema MUST executar o pipeline em fluxo contínuo (*streaming* incremental): segmentar a fala do cliente por detecção de atividade vocal, transmitir o texto do modelo de linguagem em fluxo e iniciar a síntese de voz frase a frase assim que cada trecho completo estiver disponível.
- **FR-006**: O sistema MUST suportar interrupção imediata pelo interlocutor (*barge-in*), cancelando a geração de texto em andamento, abortando a síntese pendente e limpando o buffer de áudio reproduzido de forma determinística.
- **FR-007**: O sistema MUST preservar no pipeline modular o suporte às ações/ferramentas operacionais do agente de voz (como transferência para atendente humano e classificação/encerramento de chamada), com a mesma semântica dos motores existentes.
- **FR-008**: O sistema MUST fornecer um serviço de síntese de voz open source pronto para execução local/auto-hospedada em português do Brasil (suportando Kokoro-82M com vozes brasileiras nativas e opção Piper), integrado ao ambiente operacional de voz existente.
- **FR-009**: O sistema MUST permitir testar individualmente a saúde/conectividade de cada camada (STT, LLM e TTS) e reproduzir uma prévia de áudio da voz selecionada em português do Brasil antes de ativar o agente em produção.
- **FR-010**: O sistema MUST respeitar integralmente os limites configurados de duração máxima de chamada e concorrência simultânea por workspace/agente, encerrando todas as conexões de STT, LLM e TTS ao término da chamada ou ao atingir o limite.
- **FR-011**: O sistema MUST mascarar e proteger em repouso e em trânsito todas as credenciais opcionais informadas por componente, aplicando isolamento estrito por workspace e nunca exibindo chaves em texto plano em respostas ou logs.
- **FR-012**: O sistema MUST registrar observabilidade por chamada e por turno com identificador de correlação, incluindo tempo gasto em cada camada (STT, LLM, TTS e tempo total até o primeiro áudio), motivo de encerramento e contabilização de custo separada por componente.
- **FR-013**: A interface de configuração de canais e agentes MUST seguir o padrão de alta densidade operacional em português do Brasil, mantendo explicações conceituais exclusivamente dentro de tooltips de ajuda `(?)` e exibindo nos cards/linhas de canais o resumo dos componentes modulares quando aplicável.
- **FR-014**: O pipeline modular MUST operar com todos os meios de entrada/saída de voz suportados pela plataforma (chamadas via navegador/WebRTC, WhatsApp Calling e telefonia SIP/discador) de forma transparente.

### Key Entities *(include if feature involves data)*

- **Configuração de Pipeline Modular (Voice Pipeline Configuration):** Conjunto de parâmetros associado a um agente de voz que define independentemente o componente de Reconhecimento de Fala (provedor, modelo, idioma, endereço e credencial opcional), o componente de Modelo de Linguagem (provedor, modelo, temperatura, limite de tokens, endereço e credencial opcional), o componente de Síntese de Voz (provedor, voz, velocidade, endereço e credencial opcional) e controles de fluidez conversacional (*barge-in* e tamanho mínimo de frase para síntese).
- **Agente Modular Exemplo:** Instância pré-configurada de agente de voz vinculada ao modo Pipeline Modular com Whisper local (pt-BR), GPT-4o mini e Kokoro-82M (voz brasileira padrão), disponível como referência operacional.
- **Canal Modular Exemplo:** Canal de comunicação pré-cadastrado e ativo no workspace, vinculado ao Agente Modular Exemplo, exibindo sua composição de provedores e pronto para chamadas de teste.
- **Telemetria de Turno Modular:** Registro associado a uma chamada contendo os tempos de resposta de cada etapa (fim da fala do cliente → transcrição final → primeiro token útil → primeira frase sintetizada → início da reprodução de áudio) e a estimativa de custo por camada.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001 (Paridade de Latência Conversacional):** Em chamadas de teste em português do Brasil usando o canal modular exemplo (Whisper local + GPT-4o mini + Kokoro-82M) em hardware dimensionado para voz em tempo real, o tempo mediano entre o fim da fala do interlocutor e o início da resposta falada do agente (*time-to-first-audio*) MUST ser igual ou inferior a **1,2 segundo** (p50) e **1,8 segundo** (p95), mantendo percepção conversacional equivalente aos modelos Speech-to-Speech em nuvem.
- **SC-002 (Redução de Custo Operacional):** O custo variável direto de APIs externas por minuto de chamada no canal modular exemplo (Whisper local + Kokoro-82M + GPT-4o mini) MUST ser pelo menos **80% menor** do que o custo por minuto de um canal Speech-to-Speech proprietário equivalente em nuvem, chegando a **redução de até 95–100% em APIs externas** quando combinado com LLM open source auto-hospedado.
- **SC-003 (Resposta de Interrupção / Barge-in):** Ao interromper o agente durante uma fala ativa, a interrupção do áudio reproduzido MUST ocorrer em menos de **300 milissegundos** em pelo menos **95% das interrupções**.
- **SC-004 (Qualidade de Compreensão e Voz em PT-BR):** Em um roteiro padrão de 10 turnos em português do Brasil (incluindo nomes comuns, datas e valores em reais), pelo menos **90% dos turnos** são compreendidos corretamente sem necessidade de repetição e a síntese de voz é avaliada como natural e inteligível pelos operadores.
- **SC-005 (Tempo de Configuração e Primeiro Teste):** Um administrador consegue criar e testar um novo agente modular com provedores escolhidos separadamente em menos de **3 minutos**, e consegue iniciar uma chamada de validação no canal modular exemplo em menos de **30 segundos** após abrir a tela de Canais.
- **SC-006 (Zero Regressão nos Canais Existentes):** 100% dos canais e agentes Speech-to-Speech existentes continuam operando sem alteração de comportamento, latência ou configuração após a introdução do Pipeline Modular.

## Assumptions

- **Infraestrutura para modelos open source:** Assume-se que, para atingir latência equivalente à nuvem em produção com múltiplos canais simultâneos usando Whisper local e Kokoro-82M (ou LLM auto-hospedado), o ambiente de execução de voz dispõe de CPU moderna adequada (para baixo volume / Kokoro-82M e Piper) ou GPU dedicada (para maior concorrência com Whisper e LLM local).
- **Canal padrão exemplo:** Assume-se que o canal padrão exemplo será provisionado inicialmente no tipo **WebRTC (modo Web + WhatsApp Calling)** para permitir teste imediato direto pelo navegador sem depender de tronco SIP externo, podendo o mesmo agente modular ser vinculado normalmente a canais de telefonia SIP/discador.
- **Voz brasileira padrão do exemplo:** Assume-se o uso de uma voz feminina nativa em português do Brasil do Kokoro-82M (`pf_dora`) como padrão do canal exemplo, com voz masculina (`pm_alex`) e vozes Piper PT-BR selecionáveis na mesma tela.
- **Licenciamento comercial:** Priorizam-se modelos open source com licenças permissivas para uso comercial (como Apache 2.0 no Kokoro-82M e MIT no Faster-Whisper), evitando dependência obrigatória de modelos com restrição não-comercial.
- **Idioma principal:** Português do Brasil (`pt-BR`) é o idioma padrão de todas as pré-configurações, pré-visualizações de voz e roteiros de validação, mantendo suporte configurável para outros idiomas quando suportados pelo provedor escolhido.
- **Clonagem de voz personalizada:** Clonagem zero-shot de vozes customizadas em modelos pesados (que exigem GPU de alto porte e possuem licenças restritivas) fica fora do escopo inicial desta entrega, podendo ser adicionada posteriormente como provedor adicional na mesma interface modular.
