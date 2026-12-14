# ZKR Store — Proposed Premium Catalog & Category Mapping

> **Important:** This document separates **currently available local/database-backed assets** from **proposed backend catalog additions**. No production database records or Prisma models were modified by the frontend branch.

---

## 1. Department Mapping (`src/lib/zkr-departments.ts`)

| ZKR Department | Target Backend Category Slugs | Primary Local Photography (`public/products/`) | Status |
|---|---|---|---|
| **ZKR Tech** | `electronics`, `tech`, `computers`, `laptops`, `smartphones` | `macbook.jpg`, `iphone15.jpg`, `Mechanical Keyboard.jpg`, `Wireless Mouse.jpg` | Mapped to live DB categories when seeded; shown as roadmap if absent |
| **ZKR Audio** | `audio`, `headphones`, `speakers` | `sony-wh1000xm5.jpg`, `airpods.jpg`, `Bluetooth Speaker.jpg` | Mapped to live DB categories when seeded |
| **ZKR Wearables** | `wearables`, `watches`, `smartwatches` | `Smartwatch.jpg`, `Wrist Watch.jpg` | Mapped to live DB categories when seeded |
| **ZKR Home** | `home`, `furniture`, `lighting` | `Desk Lamp.jpg`, `Black and White Office Chair.jpg`, `Coffee Mug.jpg` | Mapped to live DB categories when seeded |
| **ZKR Lifestyle** | `lifestyle`, `bags`, `travel`, `fashion`, `footwear`, `sports` | `Backpack.jpg`, `Handbag.jpg`, `nike-airmax.jpg`, `Denim Jacket.jpg` | Mapped to live DB categories when seeded |
| **ZKR Beauty** | `beauty`, `skincare`, `personal-care` | `Face Cream.jpg`, `Perfume Bottle.jpg`, `Shampoo Bottle.jpg` | Mapped to live DB categories when seeded |
| **ZKR Gaming** | `gaming`, `controllers` | `Black Sony PS4 Game Controller.jpg`, `Video Game Controller.jpg` | Mapped to live DB categories when seeded |
| **ZKR Accessories** | `accessories`, `eyewear`, `wallets` | `Wallet.jpg`, `Shallow Focus Photo of Black Ray-Ban Wayfarer Sunglasses.jpg` | Mapped to live DB categories when seeded |

---

## 2. Proposed Manufacturer & Product Additions (For Backend Seeding)

| Department | Proposed Product | Manufacturer Reference | Image Source Strategy |
|---|---|---|---|
| **ZKR Tech** | MacBook Pro 14-inch (M-series) | Apple Inc. | Existing local `/products/macbook.jpg` or Apple Newsroom press kit |
| **ZKR Tech** | iPhone 15 / Pro | Apple Inc. | Existing local `/products/iphone15.jpg` or Apple Newsroom press kit |
| **ZKR Tech** | Keychron Q1 Pro Mechanical Keyboard | Keychron | Existing local `/products/Mechanical Keyboard.jpg` or Keychron press assets |
| **ZKR Audio** | Sony WH-1000XM5 Wireless Headphones | Sony Electronics | Existing local `/products/sony-wh1000xm5.jpg` |
| **ZKR Audio** | AirPods Pro (2nd Gen) | Apple Inc. | Existing local `/products/airpods.jpg` |
| **ZKR Home** | Architectural LED Task Lamp | ZKR Home | Existing local `/products/Desk Lamp.jpg` |
| **ZKR Lifestyle** | Weatherproof Commuter Backpack | ZKR Carry | Existing local `/products/Backpack.jpg` |
| **ZKR Beauty** | Daily Barrier Moisturizer | ZKR Beauty | Existing local `/products/Face Cream.jpg` |
| **ZKR Accessories** | Ray-Ban Wayfarer Classic | EssilorLuxottica (Ray-Ban) | Existing local `/products/Shallow Focus Photo of Black Ray-Ban Wayfarer Sunglasses.jpg` |

---

## 3. Image Licensing & Verification Notes

- All product images currently referenced in `src/lib/zkr-departments.ts` and `src/app/(public)/page.tsx` are **existing local optimized assets** in `public/products/` from the verified base repository (`3ef3e50`).
- Zero external unverified URLs, watermarked stock photos, or scraped retailer images were introduced.
- When seeding new manufacturer products in the backend database, prefer official manufacturer press kits or Unsplash-licensed photography downloaded to `public/products/`.
