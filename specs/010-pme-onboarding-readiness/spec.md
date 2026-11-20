# Feature Specification: PME Onboarding Readiness & Simplification (Voll Connect para PME)

**Feature Branch**: `010-pme-onboarding-readiness`

**Created**: 2026-11-20

**Status**: Draft

**Input**: User description:
> "1. O que muda na prática para PME: Uma PME não quer contratar tronco SIP, configurar proxy/DirectCall, gerar API key na OpenAI/ElevenLabs ou entender conceitos de telecom. O que viabiliza PME no Voll Connect sem reescrever a arquitetura são dois recursos que o projeto já tem: Tronco Global Default (GLOBAL_DEFAULT) e Modo Básico da interface + Demo WebRTC (/webrtc-demo). 2. Posicionamento correto: Atendente / pré-vendedor de voz IA 24h. 3. Melhores nichos PME no Brasil: Clínicas, Imobiliárias/Concessionárias/Seguros, Recorrência. 4. Precificação sugerida previsível em R$ (Starter, Growth, Agência/Parceiro). 5. Ajustes no produto: Onboarding em 10 minutos com 4 templates prontos, Integrações populares PME (webhooks/conectores), Linguagem 100% de negócio no Modo Básico, Vitrine interativa de venda usando /webrtc-demo. 6. Canal de aquisição: Revenda via Agências/Integradores e Self-service focado em 1 nicho com demo WebRTC."

## Clarifications

### Session 2026-11-20

- Q: Como a vitrine pública de demonstração WebRTC (`/webrtc-demo`) deve controlar acesso e evitar abuso de custos de IA em produção? → A: 1 clique anônimo com token efêmero de curta duração emitido pelo backend, rate limit por IP (3 sessões/dia), captcha invisível opcional, duração máxima de 2 min e teto diário global com fallback para áudio gravado.
- Q: Como os planos em R$ (Starter, Growth, Agência) e o controle de franquia de minutos devem funcionar nesta entrega? → A: Modelo pré-pago com cotas de minutos/simultaneidade, alertas em 80%/100% e pausa automática ao atingir 100%, reutilizando/adaptando a infraestrutura de planos e pagamentos Stripe do projeto `monitor`.
- Q: Como devem ser entregues as integrações com CRMs (RD Station, Kommo, Pipedrive, Bitrix24, HubSpot, Google Sheets) e a continuidade no WhatsApp? → A: Webhooks padronizados (entrada autenticada para Speed-to-Lead em <1 min + saída pós-chamada estruturada com resumo, status, transcrição e gatilho WhatsApp) acompanhados de presets de payload e receitas copiáveis para n8n, Make, Google Sheets, RD Station, Kommo, Pipedrive, Bitrix24 e HubSpot, sem conectores OAuth nativos no backend nesta fase.
- Q: Como deve funcionar a hierarquia e a gestão de cotas para contas do tipo Agência/Parceiro com múltiplos clientes PME? → A: Workspace pai (Agência) com pool pré-pago central de minutos e workspaces filhos isolados por cliente PME, com teto mensal de minutos/simultaneidade atribuível por cliente e BYOK opcional por workspace filho.
- Q: Como o bloqueio de horário comercial (proteção Procon/Anatel) deve se comportar para disparos em massa (CSV) e para leads recebidos via Speed-to-Lead fora do horário? → A: Bloqueio padrão configurável (seg–sex 08h–20h, sáb 08h–14h, domingos bloqueados, fuso America/Sao_Paulo) com enfileiramento automático para o próximo horário comercial; opção explícita por campanha para liberar 24h apenas em Speed-to-Lead sob responsabilidade da PME.

---

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Onboarding Guiado em 10 Minutos com Templates Prontos de PME (Priority: P1)

Como dono ou gestor de uma PME (ex.: clínica, corretora ou negócio local), quero criar e colocar no ar uma campanha de voz com IA em menos de 10 minutos selecionando um modelo de negócio pronto (Confirmar Consulta, Qualificar Lead, Cobrança Amigável ou Reativar Base), preenchendo apenas as informações da minha empresa e subindo uma lista de contatos em CSV, sem precisar configurar troncos SIP, chaves de API externas ou parâmetros técnicos de telefonia.

**Why this priority**: É o principal gargalo de conversão e retenção de PMEs. Se o usuário encontrar barreiras técnicas (SIP/IA), ele abandona na primeira sessão.

**Independent Test**: Pode ser testado de ponta a ponta iniciando uma nova conta/workspace no Modo Básico, escolhendo o template "Confirmar Consulta", informando nome da clínica, carregando 5 contatos de teste via CSV e disparando a primeira chamada teste usando o tronco padrão (`GLOBAL_DEFAULT`) pré-configurado.

**Acceptance Scenarios**:
1. **Given** um usuário logado no Modo Básico iniciando o fluxo de criação de campanha, **When** ele acessa o wizard, **Then** ele vê 4 cartões de templates de negócio prontos: "Confirmar Consulta", "Qualificar Lead", "Cobrança Amigável" e "Reativar Base".
2. **Given** a seleção de um template pronto, **When** o usuário avança no assistente, **Then** os prompts de sistema, vozes recomendadas e comportamento do agente já vêm pré-preenchidos, restando apenas preencher campos amigáveis como: Nome da Empresa, Oferta/Objetivo e Horário Comercial.
3. **Given** que o workspace utiliza o plano com telefonia inclusa, **When** o usuário finaliza a campanha, **Then** o sistema associa automaticamente a linha padrão compartilhada (`GLOBAL_DEFAULT`) sem exigir nenhuma tela ou seleção de tronco SIP/proxy.
4. **Given** o upload de um arquivo CSV de contatos, **When** o arquivo é importado, **Then** o assistente mapeia automaticamente ou valida de forma simples as colunas essenciais (Nome, Telefone e Variáveis dinâmicas como Data/Valor).

---

### User Story 2 - Linguagem 100% de Negócio no Modo Básico (Priority: P1)

Como usuário PME não técnico, quero navegar pela interface sem me deparar com jargões de telecomunicações e engenharia de software (como "Tronco SIP", "Mailing", "Multiplicador de discagem", "Reconciliação", "WebRTC SDP", "Audio Codec"), para que eu consiga gerenciar contatos, velocidade e status de forma intuitiva.

**Why this priority**: Jargões técnicos assustam o tomador de decisão da PME e geram chamados desnecessários de suporte e churn precoce.

**Independent Test**: Inspeção e validação de todas as telas, botões, tooltips, modais e mensagens no Modo Básico garantindo a substituição terminológica de ponta a ponta.

**Acceptance Scenarios**:
1. **Given** a interface do Modo Básico, **When** o usuário gerencia suas listas de ligação, **Then** o termo "Mailing" é apresentado como "Lista de Contatos".
2. **Given** a configuração de cadência de chamadas, **When** o usuário define a velocidade, **Then** o termo "Multiplicador / Concorrência" é exibido como "Velocidade de Disparo" (ex.: Calma, Equilibrada, Rápida ou limite de chamadas simultâneas do plano).
3. **Given** o acompanhamento de status da campanha, **When** há chamadas em processamento ou pendências, **Then** termos como "Reconciliação" e "Trunk Fallback" são ocultados ou traduzidos como "Pendentes de confirmação" ou "Reagendamento automático".
4. **Given** a visão de canais, **When** no Modo Básico, **Then** o menu "Troncos SIP" é substituído por "Linha Telefônica" ou "Conexão de Chamadas", com indicador de status simples ("Pronto para ligar").

---

### User Story 3 - Vitrine Interativa de Venda com Demo WebRTC na Landing Page (Priority: P2)

Como potencial cliente PME visitando a página inicial do Voll Connect, quero falar em tempo real com o agente de voz diretamente pelo navegador com 1 clique (usando o `/webrtc-demo` empacotado em widget ou vitrine interativa), para entender o realismo da IA antes mesmo de solicitar demonstração comercial ou preencher um formulário extenso.

**Why this priority**: A experiência sensorial imediata de falar com a IA quebra a objeção sobre a voz parecer robótica e aumenta drasticamente a taxa de conversão em vendas self-service e inbound.

**Independent Test**: Pode ser testado abrindo a página pública/landing page em um navegador sem autenticação, clicando em "Conversar com o Agente de Demonstração", concedendo permissão de microfone e interagindo por voz.

**Acceptance Scenarios**:
1. **Given** um visitante anônimo na página inicial/landing page, **When** ele clica no botão de teste interativo, **Then** uma sessão WebRTC de áudio bidirecional é iniciada imediatamente usando um agente de demonstração pré-configurado.
2. **Given** a sessão ativa da vitrine, **When** a conversa termina (por tempo limite de demonstração de ex.: 2 minutos ou desligamento), **Then** é exibido um Call-to-Action (CTA) direto para criar conta grátis com créditos de teste ou selecionar um plano.
3. **Given** o uso público da vitrine WebRTC, **When** requisições simultâneas ou abusos ocorrerem, **Then** deve haver limitação de taxa (rate limit) por IP e duração máxima por chamada demonstrativa.

---

### User Story 4 - Integrações Plug-and-Play para Ferramentas PME (CRM, WhatsApp e Planilhas) (Priority: P2)

Como gestor de vendas ou atendimento PME, quero que os leads qualificados ou confirmações de agendamento acionem automaticamente uma mensagem no WhatsApp do cliente e atualizem meu CRM (RD Station, Kommo, Pipedrive, Bitrix24, HubSpot ou Google Sheets), para que minha operação continue sem esforço manual.

**Why this priority**: O valor de fechar ou confirmar uma consulta/lead se perde se a informação não fluir instantaneamente para o WhatsApp do cliente e para o sistema de gestão que a PME já utiliza.

**Independent Test**: Realizar uma chamada de qualificação onde o contato confirma interesse; validar se o evento de webhook/conector dispara o payload estruturado com resumo da chamada, gravação/transcrição e dispara o follow-up via WhatsApp.

**Acceptance Scenarios**:
1. **Given** a finalização de uma chamada qualificada com sucesso, **When** a regra de continuidade está ativa, **Then** o sistema gera um gatilho de webhook/notificação contendo o resumo da conversa, status do agendamento/qualificação e link da transcrição.
2. **Given** a aba de integrações da campanha no Modo Básico, **When** o usuário quer exportar resultados, **Then** ele encontra opções pré-configuradas e tutoriais passo a passo (webhooks/n8n/Make) para RD Station, Kommo, Pipedrive, Bitrix24, HubSpot e Google Sheets.
3. **Given** um webhook de entrada (ex.: lead vindo de formulário ou CRM), **When** o webhook recebe o lead dentro da janela comercial ativa (ou com modo 24h explicitamente habilitado na campanha), **Then** a chamada é disparada em menos de 1 minuto ("Speed-to-Lead"); caso chegue fora da janela comercial padrão, o lead é enfileirado automaticamente para o início do próximo horário útil.

---

### User Story 5 - Suporte a Planos Previsíveis em R$ e Isolamento Multi-Tenant para Agências e Parceiros (Priority: P3)

Como agência de tráfego, gestor de tráfego pago ou integrador de CRM, quero criar múltiplos workspaces isolados para meus clientes PME com limites de minutos e simultaneidade por plano (Starter, Growth, Agência), para que eu possa revender o Voll Connect como serviço de voz IA recorrente mantendo custos previsíveis em Reais.

**Why this priority**: A revenda via parceiros/agências é o canal de aquisição de menor CAC para PMEs no Brasil. O parceiro precisa de governança e controle de consumo.

**Independent Test**: Criação de um workspace filho por uma conta de agência/parceiro, alocação de cota de minutos em R$ e verificação do bloqueio/alerta ao atingir o limite contratado.

**Acceptance Scenarios**:
1. **Given** uma conta do tipo Agência/Parceiro, **When** ela acessa seu painel, **Then** ela pode provisionar workspaces isolados para cada um dos seus clientes PME.
2. **Given** um workspace sob um plano fixo em R$ (ex.: Starter 300-500 min, Growth 1500 min), **When** o consumo de minutos atinge 80% e 100%, **Then** alertas claros em R$ e minutos consumidos são emitidos, sem custos extras surpresa.
3. **Given** um cliente que deseja utilizar suas próprias credenciais (BYOK - Bring Your Own Key), **When** configurado na conta Agência/Enterprise, **Then** o sistema permite a inserção opcional de chaves próprias mantendo a separação de faturamento.

---

### Edge Cases

- **Esgotamento da franquia de minutos em plano PME**: O que acontece quando uma campanha atinge o limite do pacote mensal de minutos? O sistema deve pausar novos disparos com aviso amigável e permitir upgrade imediato ou recarga de pacote adicional em R$, sem derrubar chamadas em andamento.
- **Falha de entrega ou número inválido no CSV**: Se a PME subir um CSV com números fixos antigos, formatos inválidos ou celulares sem DDD, o validador do assistente deve alertar e corrigir automaticamente (ex.: sanitização de prefixos +55) antes do início do disparo.
- **Sobrecarga ou abuso da vitrine `/webrtc-demo` pública**: Como prevenir custos descontrolados de API na demonstração pública? Implementação de captcha invisível, limite estrito de 2 a 3 minutos por sessão, limite de sessões diárias por IP e fallback para modo de gravação estática se o teto de gastos diário for atingido.
- **Chamadas em horários proibidos (Proteção PME Procon/Anatel)**: Por padrão, o sistema bloqueia disparos fora da janela comercial configurável (padrão Brasil `America/Sao_Paulo`: seg–sex 08h–20h, sáb 08h–14h, domingos bloqueados) e enfileira automaticamente os contatos (tanto CSV quanto Speed-to-Lead) para o início do próximo horário útil, oferecendo uma opção explícita por campanha para liberar atendimento 24h apenas para Speed-to-Lead sob responsabilidade da PME.

---

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: O sistema DEVE fornecer no Modo Básico um assistente (wizard) de campanha com 4 templates de negócio pré-definidos:
  - **Confirmar Consulta** (Clínicas e Consultórios);
  - **Qualificar Lead** (Imobiliárias, Concessionárias, Cursos);
  - **Cobrança Amigável Preventiva** (Empresas de Recorrência/ISPs);
  - **Reativar Base de Clientes** (PMEs em geral).
- **FR-002**: Cada template DEVE conter prompts de sistema testados, variáveis dinâmicas de preenchimento rápido (Nome do Negócio, Oferta/Objetivo, Horários) e configuração recomendada de voz/IA pronta para execução.
- **FR-003**: No Modo Básico com telefonia inclusa, o sistema DEVE associar automaticamente o tronco telefônico global compartilhado (`GLOBAL_DEFAULT`), ocultando da PME qualquer tela de configuração SIP, proxy ou provedores de telecom.
- **FR-004**: O sistema DEVE manter uma camada de tradução de terminologia na interface para o Modo Básico:
  - "Tronco SIP" $\rightarrow$ "Linha Telefônica / Conexão de Chamadas"
  - "Mailing" $\rightarrow$ "Lista de Contatos"
  - "Multiplicador / Concorrência" $\rightarrow$ "Velocidade de Disparo"
  - "Reconciliação / Retentativa Técnica" $\rightarrow$ "Pendentes de Confirmação / Reagendados"
- **FR-005**: O sistema DEVE expor uma vitrine interativa baseada na rota `/webrtc-demo` utilizável em contexto público/landing page com 1 clique anônimo, protegida por emissão de token efêmero de curta duração no backend, rate limit por IP (padrão: 3 sessões/dia), verificação opcional de captcha invisível, duração máxima rígida de 2 minutos por sessão e teto diário global de sessões com fallback para demonstração em áudio gravado.
- **FR-006**: O sistema DEVE suportar um endpoint de webhook de entrada autenticado para disparo rápido de leads ("Speed-to-Lead", enfileirando chamada em menos de 1 minuto) e um webhook de saída pós-chamada com contrato JSON padronizado em `packages/shared` contendo resumo da conversa, status de qualificação/agendamento, transcrição e gatilho de continuidade para envio de mensagem no WhatsApp (com assinatura/segredo de validação).
- **FR-007**: O sistema DEVE disponibilizar na aba de integrações do Modo Básico presets de payload e receitas copiáveis passo a passo (via Webhook/n8n/Make) para conexão com Google Sheets, RD Station, Kommo, Pipedrive, Bitrix24, HubSpot e provedores de WhatsApp — sem exigir conectores OAuth nativos de CRMs dentro do `apps/api` nesta versão.
- **FR-008**: O sistema DEVE suportar modelo **pré-pago** em Reais (R$) com controle de franquia mensal/pacote de minutos e limite de chamadas simultâneas (Starter, Growth, Agência), exibindo saldo de minutos restantes e consumo em tempo real no dashboard PME, emitindo alertas em 80% e 100%, pausando automaticamente novos disparos ao esgotar o saldo pré-pago (sem derrubar chamadas em andamento) e reutilizando/adaptando a infraestrutura de planos e pagamentos via Stripe do projeto `monitor` para assinatura e recargas pré-pagas.
- **FR-009**: O sistema DEVE suportar hierarquia de **Workspace Pai (Agência/Parceiro)** com pool pré-pago central de minutos e **Workspaces Filhos isolados** por cliente PME (`parent_workspace_id`), permitindo à Agência provisionar e alternar entre clientes, definir teto mensal de minutos e chamadas simultâneas por cliente a partir do pool central, visualizar relatórios segmentados e habilitar BYOK (chaves próprias de IA/telefonia) opcionalmente por workspace filho.
- **FR-010**: O sistema DEVE aplicar bloqueio padrão de horário comercial configurável (padrão `America/Sao_Paulo`: seg–sex 08h–20h, sáb 08h–14h, domingos bloqueados), enfileirando automaticamente chamadas fora da janela (CSV e Speed-to-Lead) para o próximo horário útil, com opção explícita por campanha para liberar disparo 24h exclusivamente para Speed-to-Lead sob responsabilidade da PME.

### Key Entities

- **PMETemplate**: Entidade que encapsula o arquétipo de campanha (id, nicho, prompt base, variáveis dinâmicas, voz sugerida, gatilhos de follow-up).
- **BusinessCampaign**: Extensão simplificada do modelo de campanha contendo parâmetros de negócio (template_id, company_name, offer_details, operating_hours, contact_list_id, speed_profile).
- **PublicDemoSession**: Entidade efêmera para controle de sessões da vitrine WebRTC (ip_hash, session_token, duration_seconds, status, created_at).
- **PMEBillingProfile**: Perfil de cobrança **pré-pago** por workspace focado em limites em R$ e integrado à infraestrutura Stripe portada do projeto `monitor` (`plan_tier`: Starter | Growth | Agency, `billing_mode`: prepaid, `parent_workspace_id` opcional para clientes de agência, `monthly_included_minutes`, `allocated_minutes_cap`, `prepaid_extra_minutes`, `used_minutes`, `max_concurrency`, `byok_enabled`, `stripe_customer_id`, `stripe_subscription_id`, `paused_by_quota`).

---

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: O tempo necessário para um usuário PME criar uma conta, escolher um template, subir um CSV e iniciar o primeiro disparo teste deve ser inferior a 10 minutos (Time-to-First-Call < 10 min).
- **SC-002**: 100% das telas, formulários e modais no Modo Básico devem estar livres de termos técnicos de telecom (zero menções a "SIP", "Trunk", "Proxy", "SDP", "Mailing" no Modo Básico).
- **SC-003**: A vitrine interativa pública WebRTC deve iniciar o áudio bidirecional em menos de 3 segundos após o clique do usuário em conexões de banda larga padrão.
- **SC-004**: Redução estimada de 70% nas dúvidas e chamados de suporte relacionados a setup inicial e telefonia em novas contas de PME.
- **SC-005**: Gatilho de webhook/notificação para Speed-to-Lead e WhatsApp processado em menos de 5 segundos após a finalização da chamada qualificada.

---

## Assumptions

- O projeto já possui a infraestrutura do `GLOBAL_DEFAULT` para compartilhamento de troncos e a rota `/webrtc-demo` funcional no frontend/backend.
- O Modo Básico continuará coexistindo com o Modo Avançado (para usuários enterprise/telecom que ainda necessitam de configuração personalizada de troncos e provedores).
- O envio efetivo da mensagem de WhatsApp após a chamada utilizará conectores existentes de webhook, integradores externos (n8n, Make, Z-API, Evolution API) ou módulos parceiros de mensageria da plataforma.
- A orquestração dos modelos de voz utilizará provedores eficientes em custo (ex.: OpenAI Live / gpt-4o-mini-realtime ou pipelines balanceados) para garantir a viabilidade das margens dos planos em R$.
- A infraestrutura de planos, webhooks de cobrança e recargas pré-pagas em R$ com Stripe será portada/adaptada a partir do projeto `monitor` já existente no ecossistema da equipe.
