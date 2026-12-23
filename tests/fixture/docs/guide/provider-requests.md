---
title: Provider requests
---

Move **ProviderRequest** down a little and back up. Its three outgoing connections should stay in order.

```mermaid
---
title: The first version and what can be added
---
erDiagram
  User ||--o{ ProviderRequest : has
  User ||--o{ SupportRequest : has
  ProviderRequest |o--o{ SupportRequest : "is collected in"
  ProviderRequest ||--o{ Answer : "later: is answered by"
  ProviderRequest |o--o{ Restriction : "later: causes"
```

The same three connections can also leave a short side. Move **ProviderRequest** up or down to see how the straight line bends.

```mermaid
---
title: Requests from left to right
---
erDiagram
  direction LR
  ProviderRequest |o--o{ SupportRequest : "is collected in"
  ProviderRequest ||--o{ Answer : "is answered by"
  ProviderRequest |o--o{ Restriction : causes
```
