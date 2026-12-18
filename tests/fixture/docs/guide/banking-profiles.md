---
title: Banking profiles
description: Drag the entities to explore how a banking profile connects its holder to Bridge.
---

Drag **Business** a little to the right, then move **BusinessRelationship** between **User** and **Business**. The lines switch to the sides as the boxes line up. **Reset layout** restores the original positions.

```mermaid
---
title: After — the Bridge profile belongs to a banking profile, and its holder is a user or a business
---
erDiagram
  USER["User — the person who signs in; the holder of a personal profile"]
  BUSINESS_RELATIONSHIP["BusinessRelationship — the person's role in the company (creator)"]
  BUSINESS["Business — the company that passed KYB; the holder of a business profile"]
  COUNTRY["Country — the holder's jurisdiction; decides EEA rules (currency, SWIFT)"]
  BANKING_PROFILE["BankingProfile — the holder's membership in one banking provider"]
  BRIDGE_PROFILE["BridgeProfile — the onboarding application to Bridge (ToS, KYC or KYB)"]
  BRIDGE_CUSTOMER["BridgeCustomer — the approved customer and its wallet at Bridge"]

  USER ||--o| BUSINESS_RELATIONSHIP : "user_id, creator = true"
  BUSINESS ||--o{ BUSINESS_RELATIONSHIP : "business_id"
  USER ||--o{ BANKING_PROFILE : "user_id (the creator, for a business profile)"
  BUSINESS ||--o| BANKING_PROFILE : "business_id — NEW: Create writes it"
  BANKING_PROFILE ||--o| BRIDGE_PROFILE : "CHANGED: belongs_to by banking_profile_id"
  USER ||--o| BRIDGE_PROFILE : "user_id, personal profile only"
  BUSINESS ||--o| BRIDGE_PROFILE : "business_id — NEW: Create writes it"
  USER ||--o{ BRIDGE_PROFILE : "NEW: bridge_profiles through banking_profiles"
  BRIDGE_PROFILE ||--o| BRIDGE_CUSTOMER : "bridge_profile_id"
  COUNTRY ||--o{ BUSINESS : "NEW: belongs_to by country_alpha2"

  BANKING_PROFILE {
    uuid user_id FK "unique with provider"
    uuid business_id FK "set for a business profile"
    string provider "bridge or bridge_business"
    string external_id "no longer the join key"
  }
  BRIDGE_PROFILE {
    uuid banking_profile_id FK "CHANGED: now the link, unique"
    uuid user_id FK "exactly one of user_id and business_id"
    uuid business_id FK "exactly one of user_id and business_id"
    string external_id "Bridge customer id"
  }
  BUSINESS {
    string country_alpha2 FK
  }

  classDef changed stroke:#d97706,stroke-width:3px
  class BANKING_PROFILE,BRIDGE_PROFILE,BUSINESS,USER,COUNTRY changed
```
