# ZKR E-Commerce

A full-stack e-commerce portfolio demo for browsing products, managing carts, and placing orders. Built with Next.js 14 App Router, Prisma, PostgreSQL, and NextAuth. Card payments are enabled only when valid Stripe mode configuration is present; otherwise checkout offers a clearly labeled unpaid demo order.

---

<p align="center">
  <img src="public/logo.png" alt="ZKR E-Commerce Logo" width="140" />
</p>

<p align="center">
  A production-ready, full-stack e-commerce platform built with Next.js 14, TypeScript, Prisma,
  PostgreSQL, NextAuth, and Stripe.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Next.js-14-black?style=for-the-badge&logo=next.js" />
  <img src="https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white" />
  <img src="https://img.shields.io/badge/Prisma-2D3748?style=for-the-badge&logo=prisma" />
  <img src="https://img.shields.io/badge/PostgreSQL-316192?style=for-the-badge&logo=postgresql&logoColor=white" />
  <img src="https://img.shields.io/badge/TailwindCSS-38B2AC?style=for-the-badge&logo=tailwind-css&logoColor=white" />
  <img src="https://img.shields.io/badge/Stripe-635BFF?style=for-the-badge&logo=stripe&logoColor=white" />
  <img src="https://img.shields.io/badge/NextAuth-000000?style=for-the-badge" />
  <img src="https://img.shields.io/badge/Zustand-FF6B6B?style=for-the-badge" />
</p>

---

## Demo

**Live Website:**  
https://zkr-ecommerce.vercel.app

**Demo Admin Panel:**
https://zkr-ecommerce.vercel.app/login?redirect=/admin

**Health Check:**
https://zkr-ecommerce.vercel.app/api/internal/health (requires `OPERATIONS_SECRET`)

### Demo Accounts

Demo credentials are not published. The local seed creates an admin only when
`SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` are set. Optional demo accounts
require `SEED_DEMO_USERS=true`:

- `SEED_DEMO_PASSWORD` creates/updates `customer@zkrstore.com` and
  `viewer@zkrstore.com`.
- `SEED_DEMO_ADMIN_PASSWORD` creates/updates `demo-admin@zkrstore.com` with
  role `ADMIN` (never `SUPER_ADMIN`).

On the deployed portfolio site the same demo accounts are provisioned with
`scripts/setup-demo-accounts.mjs`; passwords live only in environment variables
or the gitignored `.env.demo.local` file. See [docs/DEMO_GUIDE.md](docs/DEMO_GUIDE.md)
for the demo customer and demo admin walkthrough, checkout fallback behavior and
known limitations.

---

## Screenshots

| Hero Section | Featured Products |
|----------|----------|
| ![Hero](screenshots/Hero.JPG) | ![Featured Products](screenshots/Featured%20Products.JPG) |

| Products Listing | Blog |
|----------|----------|
| ![Products](screenshots/Products.JPG) | ![Blog](screenshots/Blog.JPG) |

| Login | Register |
|----------|----------|
| ![Login](screenshots/Login.JPG) | ![Register](screenshots/Register.JPG) |

---

## Table of Contents

- [About the Project](#about-the-project)
- [Features](#features)
- [Tech Stack](#tech-stack)
- [Architecture Overview](#architecture-overview)
- [Folder Structure](#folder-structure)
- [Installation](#installation)
- [Environment Variables](#environment-variables)
- [Running Locally](#running-locally)
- [Production Build](#production-build)
- [Database Setup](#database-setup)
- [Authentication](#authentication)
- [Main Pages](#main-pages)
- [User Roles & Permissions](#user-roles--permissions)
- [API Overview](#api-overview)
- [Performance Optimizations](#performance-optimizations)
- [Security Features](#security-features)
- [Responsive Design](#responsive-design)
- [Accessibility](#accessibility)
- [Future Improvements](#future-improvements)
- [Deployment](#deployment)
- [Contributing](#contributing)
- [License](#license)
- [Contact](#contact)

---

## About the Project

ZKR E-Commerce is a modern shopping platform designed to feel like a real commercial product — Apple/Stripe/Linear-inspired UI, a light theme by default with a full dark "glass" theme available as a toggle, and a genuinely functional backend behind every feature.

The platform includes secure authentication, role-based access control, persistent cart and wishlist, Stripe test-mode checkout when configured, a clearly labeled unpaid demo checkout fallback, order tracking, and an admin dashboard with real database statistics.

---

## Features

### Core Features
- Secure authentication using NextAuth v4 (Credentials + Google + GitHub OAuth)
- Role-based access control (Customer, Employee, Manager, Admin, Super Admin)
- Demo accounts documented in [docs/DEMO_GUIDE.md](docs/DEMO_GUIDE.md); passwords are shared privately and never committed
- Product browsing with advanced search, filtering, and sorting
- Persistent cart with quantity controls
- Server-persisted wishlist synced across devices
- Product comparison (up to 4 products side-by-side)
- Flash deals with live countdown
- Recently viewed products

### Checkout & Orders
- Stripe Checkout integration (test mode only when correctly configured)
- Clearly labeled unpaid demo checkout fallback when Stripe is unavailable
- Shipping details and order summary
- Order history and detail pages
- Public order tracking by order number + email
- Real order status timeline (Placed → Paid → Processing → Shipped → Delivered)

### Admin Dashboard
- Real analytics: paid revenue, orders, customers, products
- Month-over-month trend percentages from actual data
- Sales chart (last 12 months)
- Top products list (most ordered in active orders, with order value)
- Full product management (create, edit, soft-delete)
- Category management (create, edit, delete)
- Inventory management (search, stock updates)
- Order management and fulfillment updates
- Customer list and customer detail

### User Account
- Profile editing (name, phone)
- Password change with current-password verification
- Theme preference (light/dark)
- Email verification flow
- Forgot/reset password with real email delivery when a verified sender is configured (see [docs/EMAIL_SETUP.md](docs/EMAIL_SETUP.md))

### Content & Legal
- Privacy Policy, Terms of Service, Cookie Policy
- FAQ, Shipping, Returns, Refund Policy
- Help Center, Careers, Contact (working contact form)
- About, Blog pages

### SEO & Infrastructure
- sitemap.xml, robots.txt
- Per-page metadata
- Middleware-based route protection

---

## Tech Stack

### Frontend
- Next.js 14 (App Router)
- React 18
- TypeScript (strict mode)

### Backend
- Next.js API Routes
- Server Actions

### Database
- PostgreSQL (Neon-compatible)
- Prisma ORM

### Authentication
- NextAuth v4

### Styling
- Tailwind CSS 3.x
- shadcn/ui components

### Animation
- Framer Motion

### State Management
- Zustand

### Forms & Validation
- React Hook Form
- Zod

### Payments
- Stripe Checkout

### Email
- Resend

### UI Icons
- Lucide React
- react-icons

---

## Architecture Overview

The system follows a modular full-stack architecture:

- **Presentation Layer**: Next.js App Router UI with Server & Client Components
- **Business Layer**: Server Actions & API Routes
- **Data Layer**: Prisma ORM + PostgreSQL
- **Auth Layer**: NextAuth v4 with middleware protection
- **State Layer**: Zustand for client-side state
- **Payment Layer**: Stripe Checkout integration

---

## Folder Structure

```bash
ZKR-Ecommerce/
├── prisma/
│   ├── schema.prisma
│   ├── migrations/
│   └── seed.ts
├── public/
│   ├── logo/
│   ├── products/
│   └── screenshots/
├── src/
│   ├── app/
│   │   ├── (public)/          # Storefront pages
│   │   ├── (auth)/            # Login, register, password reset
│   │   ├── (admin)/admin/     # Admin dashboard
│   │   ├── account/           # Customer account area
│   │   ├── api/               # Route handlers
│   │   └── layout.tsx
│   ├── components/
│   │   ├── ui/                # Base design-system primitives
│   │   ├── ecommerce/         # Product cards, cart, wishlist
│   │   ├── admin/             # Admin dashboard widgets
│   │   ├── account/           # Profile forms
│   │   ├── layout/            # Navbar, footer, mobile menu
│   │   └── legal/             # Legal page layouts
│   ├── services/              # Server actions (Prisma access)
│   ├── stores/                # Zustand stores (cart, wishlist)
│   ├── hooks/                 # Shared client hooks
│   ├── lib/                   # Auth config, email, validation
│   └── middleware.ts
└── package.json
```

---

## Installation

```bash
git clone <YOUR_REPOSITORY_URL>
cd ZKR-Ecommerce
npm install
cp .env.example .env
# Fill DATABASE_URL and AUTH_SECRET, then:
npm run db:deploy      # apply versioned migrations
npm run db:seed        # optional local demo catalog
npm run dev
```

---

## Environment Variables

```env
# Database
DATABASE_URL="postgresql://USER:PASSWORD@HOST:PORT/DATABASE"

# Authentication
AUTH_SECRET="your-auth-secret"
NEXTAUTH_URL="http://localhost:3000"

# Application
NEXT_PUBLIC_APP_URL="http://localhost:3000"

# Neon: direct (unpooled) URL used by migrations
DIRECT_URL="postgresql://USER:PASSWORD@HOST/DATABASE"

# Stripe (optional for checkout)
STRIPE_SECRET_KEY="sk_test_..."
STRIPE_PUBLISHABLE_KEY="pk_test_..."
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY="pk_test_..."

# Email (optional for transactional emails)
RESEND_API_KEY="re_..."

# OAuth (optional)
GOOGLE_CLIENT_ID="..."
GOOGLE_CLIENT_SECRET="..."
GITHUB_CLIENT_ID="..."
GITHUB_CLIENT_SECRET="..."
```

Generate AUTH_SECRET:

```bash
openssl rand -base64 32
```

---

## Running Locally

```bash
npm run dev
```

App runs at:

```
http://localhost:3000
```

---

## Production Build

```bash
npm run build
npm run start
```

Quality checks:

```bash
npx tsc --noEmit    # TypeScript strict check
npm run lint         # ESLint
npm run build        # Production build
```

---

## Database Setup

The schema is versioned in `prisma/migrations/`. Do not use `db push` on a
real database; it bypasses the migration history.

### Neon PostgreSQL

1. Create a project at [neon.tech](https://neon.tech).
2. Copy the **pooled** connection string into `DATABASE_URL`.
3. Copy the **direct** connection string into `DIRECT_URL` (migrations only).
4. Apply the migrations:

```bash
npm run db:deploy    # prisma migrate deploy — production and staging
```

For local development, `npm run db:migrate` creates a new migration after a
schema change and applies it.

### Commands

```bash
npm run db:generate   # Generate Prisma client
npm run db:migrate    # Create and apply a migration (development)
npm run db:deploy     # Apply existing migrations (production)
npm run db:status     # Show migration status
npm run db:studio     # Open Prisma Studio
npm run db:seed       # Seed demo data (local only)
npm run test:db       # Database smoke tests (skips without DATABASE_URL)
```

### Safe seeding

The seed refuses to run with `NODE_ENV=production`. It does not delete an
existing catalog unless `SEED_RESET_CATALOG=true` and `DATABASE_URL` points to
localhost. It never promotes an existing account to an admin role.

### Models

The schema covers users and accounts, catalog (categories, brands, tags,
products, images, variants), cart and wishlist, orders and order items,
reviews and ratings, coupons and flash sales, addresses and invoices,
notifications, activity and security logs, CMS pages, blog posts, newsletter,
contact messages, roles, settings and media.

---

## Authentication

- Credentials-based login with email verification
- OAuth providers: Google & GitHub
- Session-based auth with NextAuth
- Role-based access control
- Protected routes via middleware
- Server-side re-verification in sensitive actions
- Forgot/reset password with single-use tokens (1-hour expiry)
- Password-reset tokens are separate from email-verification tokens
- Login, registration and reset endpoints are rate limited

---

## Main Pages

### Public
- Home (with auto-rotating hero showcase)
- Products (listing with search, filters, pagination)
- Product Details (with related products, reviews)
- Flash Deals
- Cart & Checkout
- Order Tracking

### Authentication
- Login
- Register
- Forgot Password
- Reset Password
- Email Verification

### Account
- Dashboard
- Profile Settings
- Order History
- Order Details
- Wishlist
- Compare
- Theme Preferences

### Admin
- Dashboard (real paid analytics, charts, top products, recent orders)
- Products Management (search, add, edit, soft delete)
- Categories Management (list, add, edit, delete)
- Inventory (search, stock updates)
- Orders Management (list, filter, search, order detail, fulfillment updates)
- Customers (list, search, customer detail)
- Read-only Employee access to catalog, orders and inventory

### Legal & Content
- Privacy Policy
- Terms of Service
- Cookie Policy
- FAQ
- Shipping Policy
- Returns & Refunds
- Help Center
- Contact Us
- About Us
- Careers
- Blog

---

## User Roles & Permissions

| Role  | Permissions |
| ----- | ----------- |
| **Customer** | Browse products, add to cart, checkout, view own orders, manage wishlist, compare products |
| **Employee** | Read-only admin access to products and orders |
| **Manager** | Manage products and orders, view customers |
| **Admin** | Manage products, orders and customers |
| **Super Admin** | All admin permissions, including future role management |

---

## API Overview

- `/api/auth/*` - Authentication endpoints
- `/api/checkout` - Stripe checkout session creation
- `/api/products` - Product CRUD & search
- `/api/cart` - Cart management
- `/api/wishlist` - Wishlist operations
- `/api/compare` - Product comparison
- `/api/orders` - Order creation & retrieval
- `/api/contact` - Contact form submission
- `/api/search` - Global search with suggestions

---

## Performance Optimizations

- Next.js Server Components for reduced client bundle
- Image optimization with Next.js Image component
- Lazy loading for below-fold content
- Efficient Prisma queries with selective field loading
- Server-side rendering (SSR) for SEO-critical pages
- Debounced search to reduce API calls
- Pagination for large datasets
- Cached product data where appropriate

---

## Security Features

- NextAuth secure session management
- Middleware-based route protection
- Server-side authorization re-check on sensitive actions
- Password hashing with bcrypt
- Input validation with Zod schemas
- Role-based authorization at API and action level
- CSRF protection via NextAuth
- SQL injection prevention via Prisma ORM
- XSS protection via React's built-in escaping
- Secure HTTP headers

---

## Responsive Design

- Mobile-first UI approach
- Tablet & desktop optimized layouts
- Adaptive navigation (hamburger menu on mobile)
- Responsive product grids
- Touch-friendly interfaces
- Adaptive dashboards

---

## Accessibility

- Semantic HTML5 elements
- Keyboard navigation support
- ARIA labels and roles
- Focus management
- Color contrast compliance (WCAG AA)
- Screen reader friendly
- Skip to content links

---

## Future Improvements

- [ ] Admin: Brands, Coupons, Reviews moderation
- [ ] Product variants (color/size)
- [ ] Save-for-later in cart
- [ ] JSON-LD structured data for SEO
- [ ] Automated tests (unit & E2E)
- [ ] Email notifications for order updates
- [ ] Multi-currency support
- [ ] Product reviews & ratings system
- [ ] Advanced analytics & reporting
- [ ] Export orders to CSV/PDF

---

## Deployed Demo Limitations

- **Stripe**: production card checkout is disabled until valid Stripe mode
  configuration is present. Checkout offers a clearly labeled unpaid demo
  order instead. Demo orders are never marked paid and no webhooks are faked.
- **Email**: the production sender domain is not verified, so verification,
  password-reset and notification emails are not delivered. New self-registered
  accounts stay unverified until a valid link is opened.
- **Rate limiting**: auth, checkout, refund, contact, search and tracking
  endpoints are rate limited. Without `REDIS_URL`, limits are per-process
  best-effort; set `REDIS_URL` for shared limits across instances.

See [docs/DEMO_GUIDE.md](docs/DEMO_GUIDE.md) for demo credentials handling and
[docs/EMAIL_SETUP.md](docs/EMAIL_SETUP.md) for email setup.

## Deployment

### Vercel (Recommended)

1. Push to GitHub
2. Import repository in Vercel
3. Add environment variables from `.env.example`
4. Set `NEXTAUTH_URL` and `NEXT_PUBLIC_APP_URL` to production domain
5. Deploy

```bash
npm run build
```

### Other Platforms

- Railway
- Supabase + Vercel
- AWS Amplify
- Netlify

---

## Contributing

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/AmazingFeature`)
3. Commit your changes (`git commit -m 'Add some AmazingFeature'`)
4. Push to the branch (`git push origin feature/AmazingFeature`)
5. Open a Pull Request

---

## License

MIT License

---

## Author

**Zakariaa Adli (ZKR)**

- GitHub: [github.com/zr7791474-blip](https://github.com/zr7791474-blip)
- Email: [zr7791474@gmail.com](mailto:zr7791474@gmail.com)
- X (Twitter): [x.com/zkr_ad](https://x.com/zkr_ad)
- WhatsApp: [wa.me/212657516301](https://wa.me/212657516301)

---

## Contact

For inquiries or support:

- **Email**: [zr7791474@gmail.com](mailto:zr7791474@gmail.com?subject=ZKR%20E-Commerce%20Inquiry&body=Hello%20Zakaria,%0A%0AI%20would%20like%20to%20contact%20you%20regarding%20the%20ZKR%20E-Commerce%20project...)
- **GitHub Issues**: [Create an issue](https://github.com/zr7791474-blip/ZKR-Ecommerce/issues)
- **WhatsApp**: [wa.me/212657516301](https://wa.me/212657516301)

---

<p align="center">Made with ❤️ by ZKR</p>