# Feature Specification: Novos Canais de Agentes de Voz — Inworld STS e Cartesia

**Feature Branch**: `012-inworld-sts-agent`

**Created**: 2026-11-25

**Status**: Draft

**Input**: User description: "novo canal de agente: sts do inworld" + "inclui no plano mais um agente: cartesia"

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Configurar Agentes e Canais com Motores Inworld STS e Cartesia (Priority: P1)

Um administrador acessa o cadastro de Agentes de Voz da plataforma e escolhe entre os novos motores **Inworld STS** ou **Cartesia** para criar ou editar um agente de atendimento por voz em tempo real. No modo **Inworld STS**, ele define credencial opcional da conta Inworld (com uso da credencial padrão do ambiente quando omitida), instruções, saudação inicial, modelo conversacional, voz, modelo e velocidade de síntese e sensibilidade da detecção semântica de turno (*barge-in*). No modo **Cartesia**, ele define credencial opcional da conta Cartesia (também com fallback do ambiente) e pode optar por vincular um agente já gerenciado na Cartesia por meio de seu identificador (`ID do Agente`) ou configurar diretamente na plataforma a voz Cartesia, o modelo de síntese de voz, velocidade e expressividade, o reconhecimento de fala com detecção nativa de turno, o modelo conversacional, as instruções e a saudação inicial. Antes de ativar qualquer um dos dois motores em produção, ele executa o teste de conectividade/saúde, ouve uma prévia de voz quando disponível e vincula o agente a um canal de atendimento ou ramal.

**Why this priority**: Sem permitir o cadastro completo, a proteção de credenciais, a validação de prontidão e o vínculo a canais ou ramais para ambos os motores (`Inworld STS` e `Cartesia`), nenhuma operação real de atendimento pode ser iniciada.

**Independent Test**: Pode ser testado de forma independente acessando o cadastro de agentes, configurando um agente com `Inworld STS` e outro com `Cartesia` (testando tanto vínculo por `ID do Agente` quanto configuração direta), executando o teste de conectividade/saúde, salvando com credenciais mascaradas e vinculando ambos a canais de teste ou ramais.

**Acceptance Scenarios**:

1. **Given** um administrador autenticado no cadastro de Agentes de Voz, **When** seleciona o motor `Inworld STS`, **Then** a tela exibe de forma organizada e com alta densidade operacional em português do Brasil os campos específicos desse motor (credencial opcional, modelo conversacional, voz, modelo e velocidade de síntese, instruções, saudação inicial e sensibilidade de detecção semântica de turno), mantendo todas as explicações conceituais exclusivamente dentro de tooltips de ajuda `(?)`.
2. **Given** um administrador autenticado no cadastro de Agentes de Voz, **When** seleciona o motor `Cartesia`, **Then** a tela exibe de forma organizada e com alta densidade operacional em português do Brasil os campos específicos da Cartesia — permitindo informar credencial opcional e escolher entre vincular um agente já gerenciado na Cartesia pelo seu identificador (`ID do Agente`) ou configurar diretamente na plataforma voz, modelo de síntese, velocidade/expressividade, reconhecimento de fala com detecção nativa de turno, modelo conversacional, instruções e saudação inicial — mantendo todas as explicações conceituais exclusivamente dentro de tooltips `(?)`.
3. **Given** agentes configurados com `Inworld STS` ou `Cartesia` salvos com credenciais próprias do workspace, **When** qualquer operador ou administrador reabre o cadastro ou lista os agentes, **Then** nenhuma credencial é exposta em texto plano (permanecendo oculta/mascarada), e apenas usuários autorizados do mesmo workspace conseguem visualizar ou alterar as configurações daqueles agentes.
4. **Given** um agente configurado com `Inworld STS` ou `Cartesia` com credencial válida (própria ou padrão do ambiente), **When** o administrador aciona o teste de conectividade/saúde (e a prévia de áudio da voz selecionada, quando suportada pelo provedor), **Then** o sistema valida a comunicação com o respectivo provedor e informa com clareza se o agente está pronto para atender chamadas ou qual ajuste é necessário.
5. **Given** agentes `Inworld STS` ou `Cartesia` salvos e validados, **When** o administrador os vincula a canais (navegador/WebRTC, WhatsApp Calling ou telefonia SIP/ramal), **Then** as telas de Agentes, Canais e Ramais exibem claramente qual motor (`Inworld STS` ou `Cartesia`) e qual voz ou agente gerenciado estão configurados em cada canal, sem exigir reinicialização nem afetar outros motores.

---

### User Story 2 - Conduzir Chamadas em Tempo Real com Áudio Bidirecional, Barge-in e Ações de Atendimento (Priority: P1)

Um cliente final ou operador de teste inicia ou recebe uma chamada em um canal ou campanha vinculado a um agente **Inworld STS** ou a um agente **Cartesia** (seja via agente gerenciado na Cartesia ou configurado diretamente na plataforma), por meio de navegador/WebRTC, WhatsApp Calling ou telefonia SIP/ramal. Assim que a chamada conecta, o agente reproduz a saudação inicial configurada, escuta e responde em áudio contínuo em tempo real com voz natural em português do Brasil, interrompe imediatamente sua fala quando o interlocutor fala por cima (*barge-in*) e executa ações operacionais solicitadas durante o diálogo (como transferir para atendente humano ou encerrar chamada por spam/engano), sempre respeitando os limites de duração e concorrência do workspace.

**Why this priority**: Entregar conversação natural em tempo real com áudio bidirecional, interrupção imediata e ações de atendimento em ambos os novos provedores é o núcleo de valor da entrega.

**Independent Test**: Pode ser testado realizando chamadas completas (via teste no navegador e via ramal/chamada telefônica) contra um canal vinculado ao motor `Inworld STS` e outro vinculado ao motor `Cartesia`, verificando saudação automática, diálogo multi-turno em português do Brasil, interrupção no meio de uma resposta longa e execução de transferência para atendente humano.

**Acceptance Scenarios**:

1. **Given** um canal ativo vinculado a um agente `Inworld STS` ou `Cartesia` com saudação inicial configurada, **When** uma nova chamada é estabelecida (via navegador/WebRTC, WhatsApp Calling ou telefonia SIP), **Then** o agente reproduz a saudação inicial automaticamente logo após a conexão, sem exigir fala prévia do interlocutor.
2. **Given** uma chamada ativa atendida por um agente `Inworld STS` ou `Cartesia` (em modo gerenciado ou direto), **When** o interlocutor conversa naturalmente em português do Brasil em múltiplos turnos, **Then** a comunicação ocorre em áudio bidirecional simultâneo (fala e escuta contínuas) com preservação automática da qualidade sonora entre o canal da plataforma e o provedor, sem travamentos ou bloqueios perceptíveis no fluxo da conversa.
3. **Given** um agente `Inworld STS` ou `Cartesia` reproduzindo uma resposta longa durante a chamada, **When** o interlocutor interrompe falando por cima (*barge-in*), **Then** a reprodução em curso é cortada imediatamente, respostas obsoletas pendentes são descartadas de forma determinística e o agente passa a responder à nova fala sem misturar conteúdos anteriores.
4. **Given** um agente `Inworld STS` ou `Cartesia` habilitado com ações operacionais de atendimento, **When** o interlocutor solicita falar com um atendente humano ou quando a chamada é identificada como spam/engano segundo as diretrizes configuradas, **Then** o agente executa a ação correspondente (transferência humana ou encerramento classificado) com a mesma semântica e efeitos operacionais dos demais motores da plataforma.
5. **Given** uma chamada em andamento que atinge o tempo máximo configurado ou uma tentativa de nova chamada quando o workspace atinge seu limite de concorrência simultânea (em canais `Inworld STS` ou `Cartesia`), **When** o limite é alcançado, **Then** a sessão é encerrada ou rejeitada de forma determinística e todos os recursos locais e da sessão externa são liberados imediatamente.

---

### User Story 3 - Monitorar, Auditar e Contabilizar Custos de Chamadas Inworld STS e Cartesia (Priority: P2)

Um supervisor acompanha chamadas em andamento em canais **Inworld STS** e **Cartesia** através do Monitor em Tempo Real e, após o término, consulta o Histórico de Chamadas e os painéis de Observabilidade/Custos para auditar a gravação, a transcrição turno a turno, a latência percebida, o motivo estruturado de encerramento e a contabilização de uso e custos discriminados por motor sob o mesmo identificador de correlação, garantindo que falhas em recursos auxiliares nunca derrubem o áudio da ligação.

**Why this priority**: Operações em produção dependem de acompanhamento em tempo real, rastreabilidade ponta a ponta e controle financeiro individualizado por provedor para comparar desempenho e custo entre motores.

**Independent Test**: Pode ser testado abrindo o Monitor em Tempo Real durante chamadas ativas de `Inworld STS` e `Cartesia`, confirmando exibição ao vivo de motor, status e transcrição, e em seguida verificando gravação, transcrição completa, motivo de encerramento, latência e registro de custo separado por motor após o desligamento.

**Acceptance Scenarios**:

1. **Given** chamadas em andamento atendidas por agentes `Inworld STS` ou `Cartesia`, **When** o supervisor abre o Monitor em Tempo Real, **Then** visualiza cada chamada ativa corretamente identificada com seu respectivo motor (`Inworld STS` ou `Cartesia`), seu estado em tempo real e os turnos de transcrição à medida que acontecem.
2. **Given** chamadas `Inworld STS` e `Cartesia` concluídas, **When** o supervisor consulta o Histórico de Chamadas ou os painéis de Observabilidade/Custos, **Then** encontra sob o identificador de correlação de cada chamada o áudio gravado, a transcrição completa, métricas de latência, o motivo estruturado de encerramento e a contabilização de uso/custo discriminada pelo respectivo motor.
3. **Given** uma falha eventual em recurso auxiliar durante uma chamada ativa `Inworld STS` ou `Cartesia` (como indisponibilidade temporária de armazenamento para gravação ou atraso na redação de dados sensíveis), **When** a anomalia auxiliar ocorre, **Then** a conversa de áudio em tempo real prossegue normalmente sem cortes ou quedas e o incidente auxiliar é registrado para diagnóstico.

---

### User Story 4 - Alternar e Coexistir entre Inworld STS, Cartesia e Motores Existentes sem Regressão (Priority: P3)

Um gestor opera múltiplos canais no mesmo workspace usando simultaneamente agentes **Inworld STS**, **Cartesia** e os motores já existentes (`OpenAI`, `OpenAI Live`, `ElevenLabs STS` e `Pipeline Modular`), ou altera o motor e as configurações de um agente já cadastrado para testes comparativos de qualidade, latência e custo, sem causar indisponibilidade ou mudança de comportamento nos demais canais ativos.

**Why this priority**: Operações em produção precisam comparar provedores e migrar ramais ou campanhas gradualmente com risco zero para os canais já estabilizados.

**Independent Test**: Pode ser testado mantendo chamadas simultâneas em canais dos motores existentes, em um canal `Inworld STS` e em um canal `Cartesia` no mesmo workspace, e editando parâmetros ou alternando o motor de um agente enquanto uma ligação anterior desse agente ainda está em curso.

**Acceptance Scenarios**:

1. **Given** um workspace com agentes e canais já operando em `OpenAI`, `OpenAI Live`, `ElevenLabs STS` ou `Pipeline Modular`, **When** agentes `Inworld STS` e `Cartesia` são adicionados e operam simultaneamente no mesmo workspace, **Then** todos os canais e configurações dos motores existentes mantêm exatamente o mesmo comportamento anterior, sem degradação ou regressão.
2. **Given** uma chamada ativa atendida por um agente configurado em `Inworld STS`, `Cartesia` ou outro motor, **When** o administrador edita parâmetros (como voz, instruções ou modo) ou alterna o motor daquele agente no painel, **Then** a chamada em curso conclui normalmente com a configuração vigente no início da ligação, e as modificações passam a valer apenas para novas chamadas.

---

### Edge Cases

- **Credencial ausente, inválida ou expirada (Inworld STS ou Cartesia):** se não houver credencial válida configurada nem no agente nem no ambiente para o respectivo provedor, o teste de saúde deve indicar claramente falha de autenticação e qualquer tentativa de chamada deve encerrar de forma limpa com motivo estruturado, sem vazar chaves e sem afetar outras chamadas.
- **Identificador de agente gerenciado Cartesia inválido ou inativo:** quando configurado em modo de agente gerenciado com um `ID do Agente` inexistente, revogado ou incompatível com a credencial informada, o teste de conectividade deve sinalizar o erro de forma compreensível e eventuais chamadas devem encerrar de maneira limpa com motivo estruturado no histórico.
- **Perda de conexão ou encerramento inesperado pelo provedor:** caso a sessão externa com a Inworld ou com a Cartesia seja interrompida no meio de uma ligação, o sistema deve encerrar a chamada de forma limpa, liberar os canais de mídia e registrar o motivo estruturado para auditoria.
- **Interrupções rápidas consecutivas (*barge-in* em rajada) e ruído de fundo:** múltiplas interrupções seguidas em menos de 1 segundo em qualquer um dos dois motores não podem reproduzir áudio antigo fora de ordem; ruído contínuo de linha ou silêncio prolongado não deve gerar respostas disparadas indevidamente nem consumir turnos sem fala relevante.
- **Atingimento de limite máximo de duração ou concorrência:** ao atingir o teto configurado para duração de chamada ou máximo de chamadas simultâneas, o encerramento/rejeição deve liberar imediatamente tanto a mídia da plataforma quanto a sessão externa na Inworld ou na Cartesia, evitando cobranças excedentes ou canais presos.
- **Falha no destino da transferência humana:** caso o ramal ou destino configurado para transferência humana esteja indisponível ou recuse o atendimento durante uma chamada `Inworld STS` ou `Cartesia`, o sistema deve lidar de forma previsível sem travar a sessão em estado indefinido e registrar o desfecho no histórico.
- **Particularidades do português do Brasil (PT-BR):** números de telefone, valores monetários (ex.: "R$ 249,90"), datas, horários, CPF/CNPJ e siglas comuns do atendimento devem ser compreendidos corretamente na escuta e vocalizados naturalmente pela síntese de voz de ambos os provedores.
- **Isolamento entre organizações com chaves distintas:** workspaces diferentes configurados com suas próprias credenciais de Inworld ou Cartesia devem operar simultaneamente de forma estritamente isolada, sem qualquer possibilidade de vazamento de credencial, histórico ou áudio entre workspaces.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: O sistema MUST disponibilizar dois novos motores de agente de voz — **Inworld STS** e **Cartesia** — convivendo lado a lado com todos os motores existentes (`OpenAI`, `OpenAI Live`, `ElevenLabs STS` e `Pipeline Modular`) sem alterar seu funcionamento.
- **FR-002**: O sistema MUST permitir configurar por agente **Inworld STS**, com validação explícita de valores permitidos: credencial de acesso opcional (com fallback para credencial padrão do ambiente quando omitida), instruções do agente, saudação inicial, modelo conversacional, voz, modelo de síntese, velocidade de fala e configuração/sensibilidade da detecção semântica de turno.
- **FR-003**: O sistema MUST permitir configurar por agente **Cartesia**, com validação explícita de valores permitidos: credencial de acesso opcional (com fallback para credencial padrão do ambiente quando omitida), identificador opcional de agente gerenciado na Cartesia (`ID do Agente`) e, quando configurado diretamente na plataforma, voz Cartesia, modelo de síntese de voz, velocidade e expressividade da fala, reconhecimento de fala com detecção nativa de turno, modelo conversacional, instruções do agente e saudação inicial.
- **FR-004**: Os motores **Inworld STS** e **Cartesia** MUST funcionar de forma transparente em todos os meios de voz suportados pela plataforma (chamadas via navegador/WebRTC, WhatsApp Calling e telefonia SIP/ramais/campanhas).
- **FR-005**: O sistema MUST conduzir chamadas em ambos os motores (`Inworld STS` e `Cartesia`) com áudio bidirecional simultâneo em tempo real, preservando a compatibilidade sonora e a fluidez entre os canais da plataforma e cada provedor sem bloquear ou atrasar o fluxo de fala.
- **FR-006**: O sistema MUST suportar interrupção imediata pelo interlocutor (*barge-in*) tanto em `Inworld STS` quanto em `Cartesia`, interrompendo a reprodução em andamento e descartando respostas obsoletas pendentes de maneira determinística.
- **FR-007**: Agentes `Inworld STS` e `Cartesia` MUST suportar as ações operacionais padrão de atendimento da plataforma (transferência para atendente humano e encerramento classificado como spam/engano), mantendo a mesma semântica operacional dos motores existentes.
- **FR-008**: Quando uma saudação inicial estiver configurada em um agente `Inworld STS` ou `Cartesia`, o sistema MUST iniciá-la automaticamente logo após o estabelecimento da chamada, sem aguardar fala prévia do interlocutor.
- **FR-009**: O sistema MUST oferecer um teste sob demanda de conectividade e saúde para agentes `Inworld STS` e `Cartesia` no cadastro (validando também o identificador de agente gerenciado quando informado na Cartesia), retornando diagnóstico claro de sucesso ou falha, além de prévia de áudio da voz selecionada quando suportada pelo provedor.
- **FR-010**: O sistema MUST proteger credenciais configuradas em agentes `Inworld STS` e `Cartesia` tanto armazenadas quanto durante o uso, mascarando valores sensíveis em todas as respostas e telas, omitindo segredos de registros de auditoria e aplicando isolamento estrito por workspace.
- **FR-011**: O sistema MUST impor deterministicamente os limites configurados de duração máxima de chamada e concorrência simultânea por workspace/agente, encerrando ou rejeitando chamadas excedentes em `Inworld STS` ou `Cartesia` e liberando de imediato os recursos locais e a sessão no provedor.
- **FR-012**: O sistema MUST registrar rastreabilidade completa vinculada ao identificador de correlação da chamada para `Inworld STS` e `Cartesia`, contemplando eventos de ciclo de vida, latência por turno, motivo estruturado de encerramento, transcrição, gravação (garantindo que falhas em recursos auxiliares nunca interrompam o áudio da chamada) e contabilização de uso e custo discriminada por motor.
- **FR-013**: O sistema MUST exibir a identificação clara do motor (`Inworld STS` ou `Cartesia`) e da voz ou agente gerenciado configurado no Monitor em Tempo Real e nos resumos de Agentes de Voz, Canais, Ramais e Histórico de Chamadas.
- **FR-014**: As telas de cadastro e edição de agentes `Inworld STS` e `Cartesia` MUST seguir o padrão de alta densidade operacional em português do Brasil, apresentando orientações conceituais e ajuda sobre os parâmetros exclusivamente dentro de tooltips `(?)`.
- **FR-015**: Alterações de parâmetros ou troca de motor em um agente existente (de ou para `Inworld STS`, `Cartesia` ou demais motores) MUST aplicar-se exclusivamente a novas chamadas iniciadas após o salvamento, sem interromper ou alterar chamadas já em andamento.

### Key Entities *(include if feature involves data)*

- **Configuração de Agente Inworld STS:** Conjunto de parâmetros vinculados a um agente de voz que determina o uso do motor `Inworld STS`, incluindo credencial opcional protegida, diretrizes comportamentais, saudação inicial, modelo conversacional, voz, modelo e velocidade de síntese, e critérios de detecção semântica de turno e interrupção.
- **Configuração de Agente Cartesia:** Conjunto de parâmetros vinculados a um agente de voz que determina o uso do motor `Cartesia`, incluindo credencial opcional protegida, identificador opcional de agente gerenciado na Cartesia e parâmetros diretos de voz, modelo de síntese, velocidade/expressividade, reconhecimento de fala com detecção de turno, modelo conversacional, diretrizes comportamentais e saudação inicial.
- **Sessão de Chamada de Voz (Inworld STS / Cartesia):** Instância ativa de atendimento associada a um identificador de correlação, ao motor selecionado e a um canal/chamada da plataforma, responsável pelo ciclo de vida em tempo real (abertura, saudação, turnos bidirecionais, interrupções, ações operacionais, limites de tempo/concorrência e encerramento estruturado).
- **Registro de Uso e Custo por Motor (Inworld STS / Cartesia):** Apuração vinculada ao identificador de correlação da chamada e ao respectivo motor (`Inworld STS` ou `Cartesia`), contendo duração, consumo reportado ou estimado pela sessão e respectivo custo contabilizado para auditoria e faturamento por workspace.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001 (Latência Conversacional):** Em chamadas de validação em português do Brasil nos canais `Inworld STS` e `Cartesia`, o tempo mediano percebido entre o término da fala do interlocutor e o início da resposta falada do agente MUST ser igual ou inferior a **1,0 segundo** (p50) e **1,6 segundo** (p95) em ambos os motores.
- **SC-002 (Resposta de Interrupção / Barge-in):** Ao interromper a fala do agente durante uma resposta ativa em `Inworld STS` ou `Cartesia`, a interrupção do áudio reproduzido ao interlocutor MUST ocorrer em menos de **300 milissegundos** em pelo menos **95% das interrupções** válidas.
- **SC-003 (Tempo de Configuração e Primeira Chamada):** Um administrador familiarizado com a plataforma consegue cadastrar ou ajustar um agente `Inworld STS` ou `Cartesia`, aprovar o teste de conectividade, vinculá-lo a um canal e iniciar a primeira chamada de teste funcional em menos de **3 minutos** para qualquer um dos dois motores.
- **SC-004 (Confiabilidade nas Ações de Atendimento):** Em roteiros de teste solicitando explicitamente transferência para humano ou encerramento por chamada indesejada, pelo menos **95% das solicitações** em cada novo motor (`Inworld STS` e `Cartesia`) devem resultar na execução correta da ação esperada na primeira tentativa.
- **SC-005 (Rastreabilidade e Controle de Limites):** **100%** das chamadas `Inworld STS` e `Cartesia` concluídas ou encerradas por erro devem possuir identificador de correlação, identificação correta do motor, motivo estruturado de término e registro de uso/custo; e **100%** das chamadas que atingirem limite de duração ou concorrência devem ser encerradas ou rejeitadas dentro do teto configurado sem sessões órfãs.
- **SC-006 (Zero Regressão nos Motores Existentes):** **100%** dos canais e agentes operando com `OpenAI`, `OpenAI Live`, `ElevenLabs STS` e `Pipeline Modular` mantêm funcionamento e desempenho inalterados após a introdução dos motores `Inworld STS` e `Cartesia`.

## Assumptions

- **Contas e credenciais nos provedores:** Assume-se que o operador ou ambiente possui acesso válido ao serviço Inworld Realtime Speech-to-Speech e/ou à Cartesia, podendo definir cada credencial globalmente no ambiente como padrão ou por agente para isolamento de cobrança por workspace.
- **Modos de operação na Cartesia:** Assume-se que o motor Cartesia suporta tanto o uso de um agente já criado e gerenciado no painel da própria Cartesia (via identificador único do agente) quanto a configuração direta de voz, reconhecimento de fala, modelo conversacional e instruções dentro da plataforma.
- **Idioma padrão:** Assume-se português do Brasil (`pt-BR`) como idioma principal de interface, pré-configurações e validação em ambos os provedores, preservando suporte a outros idiomas aceitos por cada motor quando instruídos no agente.
- **Reaproveitamento da infraestrutura existente:** Assume-se o reaproveitamento integral das capacidades já consolidadas da plataforma para gerenciamento de canais (WebRTC, WhatsApp Calling, telefonia SIP e ramais), isolamento entre workspaces, limites de chamadas, gravação, redação de dados sensíveis e monitor em tempo real.
- **Valores padrão para criação rápida:** Assume-se que ao selecionar `Inworld STS` ou `Cartesia`, a interface pré-seleciona valores recomendados (modelo conversacional, voz padrão, modelo de síntese e sensibilidade equilibrada de detecção de turno) para reduzir o esforço de configuração inicial.
- **Escopo de gerenciamento de vozes:** Assume-se que o administrador informa ou seleciona vozes já disponibilizadas na plataforma ou em suas contas da Inworld ou Cartesia; fluxos de treinamento ou upload para clonagem de novas vozes diretamente na plataforma ficam fora do escopo inicial desta entrega.
- **Provisionamento de canais de exemplo:** Diferente do modo Pipeline Modular totalmente local, assume-se que não são criados automaticamente canais de exemplo ativos sem credenciais externas válidas configuradas para os respectivos provedores.
