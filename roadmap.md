# Publicação coordenada autorizada
- [x] Corrigir contratos pré-pagos de 6/12 meses no frontend/backend e testar sem produção.
- [ ] Aplicar SQL revisado de pacotes e publicar backend/frontend — aguardando autorização de produção; nada aplicado neste passo.
- [x] Verificar backup privado e preservar dados das quatro tabelas.
- [x] Aplicar três migrations ordenadas e publicar somente a Edge Function existente.
- [x] Finalizar conferência de permissões e restrições, mantendo flags e frontend intactos.

# Revendedores
- [x] Criar registros separados de revendedores e vendas de créditos com acesso protegido.
- [x] Criar página de revendedores com preços, histórico, cadastro e edição/exclusão.
- [x] Exibir totais de recebido, gasto e lucro por revendedor e mês, sem misturar com clientes.
- [x] Adicionar navegação e verificar em tela pequena e grande.

# Renovação e meses pagos
- [x] Corrigir a data financeira em renovações vencidas e mensais, preservando a extensão antecipada.
- [x] Permitir qualquer quantidade válida de meses pagos no fluxo de renovação e aplicar o crédito já existente.
- [x] Testar cálculos e conferir a janela de renovação em telas pequenas.

# Mensagem para vencidos
- [x] Salvar uma segunda mensagem editável nas configurações.
- [x] Usar a mensagem de vencidos somente para clientes vencidos, em ambas as visualizações.
- [ ] Conferir o texto, os links e a edição no celular.

# Créditos dos servidores
- [ ] Informar saldo inicial e compras por servidor, com histórico e ajustes.
- [ ] Descontar um crédito por renovação mensal de cliente, inclusive pacote já pago; não descontar vendas a revendedores.
- [ ] Alertar quando o saldo chegar ao mínimo escolhido e prever necessidade para hoje, 5 e 10 dias.
- [ ] Conferir renovação, saldos e alertas em tela pequena e grande.
