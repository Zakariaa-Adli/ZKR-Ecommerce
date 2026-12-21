# ZKR Store

<p align="center">
  <img src="public/brand/zkr-monochrome-white.jpg" alt="ZKR Store logo" width="150" />
</p>

<p align="center">
  A full-stack e-commerce portfolio demo with a storefront, customer accounts,
  order tracking, and an admin panel.
</p>

<p align="center">
  <a href="https://zkr-ecommerce.vercel.app"><strong>Live Demo</strong></a>
  ·
  <a href="docs/DEMO_GUIDE.md">Demo Guide</a>
</p>

## Demo accounts

Public demo accounts for reviewing the live portfolio demo. Do not enter real
personal information. These are dedicated demo accounts, not personal accounts.

| Role | Email | Password | Access |
| --- | --- | --- | --- |
| Customer (`CUSTOMER`) | `customer@zkrstore.com` | `kbUWjpWQf3RKLAmTOyiz83FC!Aa1` | Storefront, cart, demo checkout, order history, cancel unpaid orders |
| Admin (`ADMIN`) | `demo-admin@zkrstore.com` | `OBIUudutaxwKGXJnnDtEcuj5!Aa1` | Admin dashboard, orders, products, categories, inventory, customers. Not `SUPER_ADMIN`. |
| Read-only employee (`EMPLOYEE`) | `viewer@zkrstore.com` | `q4Xm3OsnmV56WKY2gYGX7ra7!Aa1` | Read-only admin views. Write controls are hidden and blocked on the server. |

## Demo limitations

- **Real payments are not configured.** Card checkout is disabled in the live
  demo. Checkout offers a clearly labeled unpaid demo order. No card is charged,
  and demo orders are never marked paid.
- **Email delivery is not configured.** Verification and password-reset emails
  are not delivered. Demo accounts are active and verified; use them to sign in.
- **Demo data is shared.** Order updates, product edits, and stock changes affect
  the live portfolio demo.
- **Only the demo accounts above are published.** No production API keys or
  private credentials are included in this repository.

## Features

- Storefront: catalog, search, filters, product pages, cart, and clearly labeled
  unpaid demo checkout.
- Accounts: sign in, order history, order details, cancellation of eligible
  unpaid orders, and public order tracking.
- Admin: dashboard metrics, order fulfillment, products, categories, inventory,
  customers, and read-only employee access.
- Security: role-based server authorization, session checks against the
  database, rate limits, and payment-safe demo boundaries.

## Tech stack

- Next.js 15 (App Router), React 18, TypeScript
- Prisma 5 and PostgreSQL (Neon)
- NextAuth v4 and Zod
- Tailwind CSS, Radix UI, Recharts, Zustand
- Stripe SDK and Resend SDK (not configured in the live demo)
- Vercel

## Screenshots

All "latest" screenshots were captured from the live deployment on December 21,
2026.

### Desktop

| Home | Products |
| --- | --- |
| ![Home page](screenshots/latest/desktop/01-home.jpg) | ![Products page](screenshots/latest/desktop/02-products.jpg) |
| Product details | Cart |
| ![Product details](screenshots/latest/desktop/03-product-detail.jpg) | ![Cart](screenshots/latest/desktop/04-cart.jpg) |
| Demo checkout | Customer orders |
| ![Demo checkout](screenshots/latest/desktop/05-checkout-demo.jpg) | ![Customer orders](screenshots/latest/desktop/06-customer-orders.jpg) |
| Admin dashboard | Admin orders |
| ![Admin dashboard](screenshots/latest/desktop/07-admin-dashboard.jpg) | ![Admin orders](screenshots/latest/desktop/08-admin-orders.jpg) |

### Mobile

| Home | Products | Product details |
| --- | --- | --- |
| ![Mobile home](screenshots/latest/mobile/m01-home.jpg) | ![Mobile products](screenshots/latest/mobile/m02-products.jpg) | ![Mobile product details](screenshots/latest/mobile/m03-product-detail.jpg) |
| Demo checkout | Admin dashboard | |
| ![Mobile demo checkout](screenshots/latest/mobile/m04-checkout-demo.jpg) | ![Mobile admin dashboard](screenshots/latest/mobile/m05-admin-dashboard.jpg) | |

### Before / after

The "before" screenshots show the earlier ZKR E-Commerce interface. The "after"
screenshots show the current ZKR Store design, monochrome logo, and updated
checkout and admin experience.

| Page | Before | After |
| --- | --- | --- |
| Home | ![Before home](screenshots/Hero.JPG) | ![After home](screenshots/latest/desktop/01-home.jpg) |
| Products | ![Before products](screenshots/Products.JPG) | ![After products](screenshots/latest/desktop/02-products.jpg) |
| Login | ![Before login](screenshots/Login.JPG) | ![After login](screenshots/latest/desktop/09-login.jpg) |

## Run locally

Requirements: Node.js 20+, PostgreSQL, and npm.

```bash
npm install
cp .env.example .env.local
# Set DATABASE_URL, DIRECT_URL, AUTH_SECRET, NEXTAUTH_SECRET, and NEXT_PUBLIC_APP_URL
npx prisma migrate deploy
npm run db:seed
npm run dev
```

Open `http://localhost:3000`.

Optional Stripe, Resend, and Redis values are documented in `.env.example` and
`docs/`. Without Stripe, checkout uses the unpaid demo flow.

## License

MIT
