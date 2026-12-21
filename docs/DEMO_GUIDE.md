# Portfolio Demo Guide

This guide describes the public portfolio demo on the deployed ZKR Ecommerce
site. The public demo account credentials are listed in the project README.
These are dedicated demo accounts, not personal accounts.

## Demo accounts

| Role | Email | Access |
| --- | --- | --- |
| Customer | `customer@zkrstore.com` | Storefront, cart, checkout, order history, cancellation of unpaid orders |
| Demo admin | `demo-admin@zkrstore.com` | Admin dashboard (role `ADMIN`), orders, product status updates, products, categories, inventory, customers |
| Read-only staff | `viewer@zkrstore.com` | Admin read-only product, category, inventory, order and customer views (role `EMPLOYEE`) |

Demo account passwords are provisioned from environment variables and are not
printed by the setup scripts. The source values for local verification live in
the gitignored `.env.demo.local` file. The public demo credentials are
intentionally documented in the README for portfolio review.

- `demo-admin@zkrstore.com` is created with role `ADMIN` (not
  `SUPER_ADMIN`) and a verified email.
- Existing demo customer/viewer passwords can be rotated without changing their
  role or verification state.
- Personal accounts are never touched by the demo setup script.

## Demo customer flow

1. Sign in at `/login` with the demo customer account.
2. Browse `/products`, open a product, add it to the cart, and adjust
   quantities in `/cart`.
3. Go to `/checkout` and fill in the shipping details.
4. Checkout behavior:
   - If Stripe test mode is correctly configured, the form redirects to
     Stripe's hosted test checkout. Use test card `4242 4242 4242 4242`, any
     future expiry date and any CVC. Never use a real card.
   - If Stripe card payments are unavailable in the deployment, checkout shows
     a clearly labeled **Demo checkout available — no payment** panel. Choose
     **Place demo order (no payment)**. The order is saved to the database with
     `paymentMethod = demo`, `paymentStatus = PENDING` and reserved stock. No
     payment is collected and the order is never marked paid.
5. The success page shows **Demo order placed** for demo orders. The order then
   appears in `/account/orders` and `/account/orders/<orderNumber>`, where an
   unpaid pending order can be cancelled (stock is released). A demo order
   reserves stock until it is cancelled or marked shipped/delivered by an
   admin; shipping/delivering consumes the reservation without collecting
   payment.
6. Order tracking is also available on `/track-order` with the order number and
   the customer email.

## Demo admin flow

1. Sign in at `/login` with `demo-admin@zkrstore.com`.
2. `/admin` shows real dashboard statistics from the database (paid revenue,
   order counts, customers, products, and top products by units ordered in
   active orders; order value is shown separately from paid revenue).
3. `/admin/orders` lists real orders. Open an order to see items, customer,
   shipping address, payment attempts, transitions, and refunds.
   - Paid orders can move through fulfillment (`PROCESSING` → `SHIPPED` →
     `DELIVERED`).
   - Unpaid demo orders can also move through fulfillment without changing
     their payment status, so they stay visibly unpaid.
   - Refunds are available only for paid Stripe orders. Demo orders are never
     refunded through Stripe.
4. `/admin/products` supports search, add, edit and soft delete.
5. `/admin/categories` supports list, add, edit and delete (a category with
   products cannot be deleted).
6. `/admin/inventory` shows real stock levels and lets admins update stock.
7. `/admin/customers` lists customer accounts with real order counts and
   lifetime paid spend.

Read-only `EMPLOYEE` accounts can view admin catalog, inventory, orders and
customers, but all write controls are hidden and all admin server actions
re-check permissions on the server.

## Known limitations

- **Email delivery**: production email delivery needs a verified sender domain
  in Resend (see `docs/EMAIL_SETUP.md`). New self-registration cannot complete
  email verification until that is configured. Use the demo accounts above.
- **Stripe in production**: when Stripe test keys or the expected mode are not
  configured in the deployment, card checkout is disabled and the clearly
  labeled unpaid demo checkout is offered instead. Demo orders are never
  marked paid and no webhooks are simulated.
- **Admin scope**: analytics, brands, media, coupons, reviews, pages, blog,
  newsletter, messages, employees, roles, settings, logs and notifications
  admin screens are not implemented. Their placeholder links were removed.
