---
name: mermaid-design
description: Design or revise Mermaid diagrams for Alpha chat and its editor preview.
---

# Mermaid design

- Give each diagram one question to answer. Use a flowchart for decisions, a sequence diagram for handoffs, or a state diagram for lifecycles.
- Write a fenced `mermaid` block in chat. For a narrow sidebar, run longer flows top to bottom (`flowchart TD`). Left to right works well for a few short stages.
- Use the reader’s terms. Keep node labels short, label decision branches with outcomes, and group related steps. If labels crowd or edges cross repeatedly, split the overview from the detail.
- Leave canvas sizing, padding, and colors to Alpha. Distinguish paths with words or shapes so they read in every theme. Readers can select **Open diagram** to zoom into details.
