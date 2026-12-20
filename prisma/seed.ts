import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { demoProducts } from '../src/lib/demo-products';
import { slugify } from '../src/lib/utils';

const prisma = new PrismaClient();

async function main() {
  console.log('🌱 Seeding database...');

  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run the demo seed in production.');
  }

  // Catalog cleanup is destructive and off by default. A normal `prisma db
  // seed` must never remove a real catalog; set SEED_RESET_CATALOG=true only
  // for a throwaway local database.
  if (process.env.SEED_RESET_CATALOG === 'true') {
    if (!/(localhost|127\.0\.0\.1)/.test(process.env.DATABASE_URL || '')) {
      throw new Error(
        'Refusing SEED_RESET_CATALOG: DATABASE_URL is not a local database.'
      );
    }

    await prisma.productImage.deleteMany();
    await prisma.product.deleteMany();
    await prisma.category.deleteMany();
    await prisma.brand.deleteMany();
    await prisma.coupon.deleteMany();
    await prisma.page.deleteMany();

    console.log('⚠️  SEED_RESET_CATALOG=true — existing catalog removed.');
  } else {
    console.log(
      'ℹ️  Existing catalog preserved. Set SEED_RESET_CATALOG=true to clear products, categories, brands, coupons and pages on a local database.'
    );
  }

  // Privileged account — only created when explicitly configured. There is
  // no published or predictable admin password in this repository.
  const adminEmail = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;

  if (adminEmail && adminPassword) {
    const existing = await prisma.user.findUnique({
      where: { email: adminEmail },
    });

    if (existing) {
      // Never promote an existing account implicitly. A seed run must not be
      // able to turn a customer into a SUPER_ADMIN.
      if (existing.role !== 'SUPER_ADMIN' && existing.role !== 'ADMIN') {
        console.warn(
          '⚠️  An account with SEED_ADMIN_EMAIL exists with a non-admin role. Refusing to promote it. Use a different email or change the role explicitly.'
        );
      } else if (process.env.SEED_ADMIN_ROTATE_PASSWORD === 'true') {
        const adminPasswordHash = await bcrypt.hash(adminPassword, 12);
        await prisma.user.update({
          where: { id: existing.id },
          data: { password: adminPasswordHash, emailVerified: new Date() },
        });
        console.log('✅ Existing admin password rotated.');
      } else {
        console.log(
          '✅ Existing admin kept unchanged. Set SEED_ADMIN_ROTATE_PASSWORD=true to rotate its password.'
        );
      }
    } else {
      const adminPasswordHash = await bcrypt.hash(adminPassword, 12);

      await prisma.user.create({
        data: {
          email: adminEmail,
          name: 'Admin User',
          firstName: 'Admin',
          lastName: 'User',
          password: adminPasswordHash,
          role: 'SUPER_ADMIN',
          emailVerified: new Date(),
        },
      });

      console.log('✅ Admin user created.');
    }
  } else {
    console.warn(
      '⚠️  Skipping admin seed. Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD to create one.'
    );
  }

  // Optional demo accounts — off by default, and never with a published
  // password. EMPLOYEE is read-only in the admin area.
  const demoUsersEnabled = process.env.SEED_DEMO_USERS === 'true';
  const demoPassword = process.env.SEED_DEMO_PASSWORD;

  if (demoUsersEnabled && demoPassword) {
    const demoPasswordHash = await bcrypt.hash(demoPassword, 12);

    await prisma.user.upsert({
      where: { email: 'customer@zkrstore.com' },
      update: { password: demoPasswordHash, emailVerified: new Date() },
      create: {
        email: 'customer@zkrstore.com',
        name: 'Demo Customer',
        firstName: 'Demo',
        lastName: 'Customer',
        password: demoPasswordHash,
        role: 'CUSTOMER',
        emailVerified: new Date(),
      },
    });

    await prisma.user.upsert({
      where: { email: 'viewer@zkrstore.com' },
      update: { password: demoPasswordHash, emailVerified: new Date() },
      create: {
        email: 'viewer@zkrstore.com',
        name: 'Demo Viewer',
        firstName: 'Demo',
        lastName: 'Viewer',
        password: demoPasswordHash,
        role: 'EMPLOYEE',
        emailVerified: new Date(),
      },
    });

    console.log('✅ Demo customer and viewer accounts ready.');
  } else {
    console.warn(
      '⚠️  Skipping demo customer/viewer seed. Set SEED_DEMO_USERS=true and SEED_DEMO_PASSWORD to create them.'
    );
  }

  // Optional dedicated demo admin (ADMIN role, never SUPER_ADMIN). It has its
  // own password variable so it can be rotated independently of the customer
  // and viewer demo accounts.
  const demoAdminPassword = process.env.SEED_DEMO_ADMIN_PASSWORD;
  if (demoUsersEnabled && demoAdminPassword) {
    const demoAdminPasswordHash = await bcrypt.hash(demoAdminPassword, 12);

    await prisma.user.upsert({
      where: { email: 'demo-admin@zkrstore.com' },
      update: {
        password: demoAdminPasswordHash,
        emailVerified: new Date(),
        status: 'active',
        deletedAt: null,
      },
      create: {
        email: 'demo-admin@zkrstore.com',
        name: 'Demo Admin',
        firstName: 'Demo',
        lastName: 'Admin',
        password: demoAdminPasswordHash,
        role: 'ADMIN',
        emailVerified: new Date(),
      },
    });

    console.log('✅ Demo admin account ready (role ADMIN).');
  } else {
    console.warn(
      '⚠️  Skipping demo admin seed. Set SEED_DEMO_USERS=true and SEED_DEMO_ADMIN_PASSWORD to create it.'
    );
  }

  // Categories — the original 5 plus every category used by the shared
  // demo product catalog (src/lib/demo-products.ts), so seeded real
  // products and the catalog use exactly the same category taxonomy.
  const baseCategoryDefs = [
    { name: 'Electronics', slug: 'electronics', description: 'Latest gadgets and devices' },
    { name: 'Fashion', slug: 'fashion', description: 'Trendy clothing and accessories' },
    { name: 'Home & Garden', slug: 'home-garden', description: 'Everything for your home' },
    { name: 'Sports', slug: 'sports', description: 'Sports equipment and gear' },
    { name: 'Books', slug: 'books', description: 'Bestselling books' },
  ];

  const demoCategoryDefs = Array.from(
    new Map(
      demoProducts.map((p) => [
        p.category.slug,
        { name: p.category.name, slug: p.category.slug, description: `${p.category.name} products` },
      ])
    ).values()
  ).filter((c) => !baseCategoryDefs.some((b) => b.slug === c.slug));

  const categoryDefs = [...baseCategoryDefs, ...demoCategoryDefs];

  const categories: any[] = [];
  for (const def of categoryDefs) {
    const category = await prisma.category.upsert({
      where: { slug: def.slug },
      update: {},
      create: def,
    });
    categories.push(category);
  }

  const categoryBySlug = new Map(categories.map((c: any) => [c.slug, c]));

  console.log('✅ Categories created:', categories.length);

  // Brands — the original 5 plus one brand per unique brand name in the
  // demo catalog.
  const baseBrandDefs = [
    { name: 'Apple', slug: 'apple' },
    { name: 'Samsung', slug: 'samsung' },
    { name: 'Nike', slug: 'nike' },
    { name: 'Adidas', slug: 'adidas' },
    { name: 'Sony', slug: 'sony' },
  ];

  const demoBrandDefs = Array.from(new Set(demoProducts.map((p) => p.brand)))
    .map((name) => ({ name, slug: slugify(name) }))
    .filter((b) => !baseBrandDefs.some((base) => base.slug === b.slug));

  const brandDefs = [...baseBrandDefs, ...demoBrandDefs];

  const brands: any[] = [];
  for (const def of brandDefs) {
    const brand = await prisma.brand.upsert({
      where: { slug: def.slug },
      update: {},
      create: def,
    });
    brands.push(brand);
  }

  const brandBySlug = new Map(brands.map((b: any) => [b.slug, b]));

  console.log('✅ Brands created:', brands.length);

  // FIXED IMAGES (ONE PER PRODUCT - CLEAN)
  const productImages: Record<string, string[]> = {
    'iphone-15-pro-max': ['/products/iphone15.jpg'],
    'macbook-pro-16': ['/products/macbook.jpg'],
    'airpods-pro-2': ['/products/airpods.jpg'],
    'nike-air-max-270': ['/products/nike-airmax.jpg'],
    'sony-wh-1000xm5': ['/products/sony-wh1000xm5.jpg'],
  };

  const products = [
    {
      name: 'iPhone 15 Pro Max',
      slug: 'iphone-15-pro-max',
      sku: 'IPHONE-15-PM-256',
      description:
        'The most advanced iPhone ever with A17 Pro chip, titanium design, and pro camera system.',
      shortDescription: 'Latest iPhone with A17 Pro chip',
      price: 1199,
      compareAtPrice: 1299,
      stock: 50,
      categoryId: categories[0].id,
      brandId: brands[0].id,
      isFeatured: true,
      isNew: true,
    },
    {
      name: 'MacBook Pro 16"',
      slug: 'macbook-pro-16',
      sku: 'MBP-16-M3-512',
      description: 'Supercharged by M3 Pro or M3 Max chip.',
      shortDescription: 'Powerful laptop with M3 chip',
      price: 2499,
      stock: 25,
      categoryId: categories[0].id,
      brandId: brands[0].id,
      isFeatured: true,
      isBestSeller: true,
    },
    {
      name: 'AirPods Pro 2',
      slug: 'airpods-pro-2',
      sku: 'APP-2-USB-C',
      description: 'Adaptive Audio and USB-C charging.',
      shortDescription: 'Premium wireless earbuds',
      price: 249,
      compareAtPrice: 279,
      stock: 100,
      categoryId: categories[0].id,
      brandId: brands[0].id,
      isNew: true,
    },
    {
      name: 'Nike Air Max 270',
      slug: 'nike-air-max-270',
      sku: 'NIKE-AM270-BLK',
      description: 'Nike lifestyle Air Max sneaker.',
      shortDescription: 'Iconic lifestyle sneaker',
      price: 150,
      stock: 75,
      categoryId: categories[3].id,
      brandId: brands[2].id,
      isFeatured: true,
    },
    {
      name: 'Sony WH-1000XM5',
      slug: 'sony-wh-1000xm5',
      sku: 'SONY-WH1000XM5',
      description: 'Industry-leading noise cancellation.',
      shortDescription: 'Premium noise-cancelling headphones',
      price: 399,
      compareAtPrice: 449,
      stock: 40,
      categoryId: categories[0].id,
      brandId: brands[4].id,
      isBestSeller: true,
    },
  ];

  // Images already covered by the 5 hand-authored products above — skip
  // these when generating the rest from the shared demo catalog so we
  // never create a duplicate-looking product for the same image.
  const alreadySeededImages = new Set(
    Object.values(productImages).flat()
  );

  const generatedProducts = demoProducts
    .filter((p) => !alreadySeededImages.has(p.images[0].url))
    .map((p) => {
      const slug = p.slug.replace(/^demo-/, '');
      const category = categoryBySlug.get(p.category.slug) as any;
      const brand = brandBySlug.get(slugify(p.brand)) as any;

      return {
        name: p.name,
        slug,
        sku: p.sku,
        description: p.description,
        shortDescription: p.description.slice(0, 80),
        price: p.price,
        compareAtPrice: p.compareAtPrice ?? undefined,
        stock: p.stock,
        categoryId: category.id,
        brandId: brand.id,
        isFeatured: p.isFeatured,
        isNew: p.isNew,
        isBestSeller: (p.averageRating ?? 0) >= 4.7 && (p._count.ratings ?? 0) >= 150,
        imageUrl: p.images[0].url,
      };
    });

  console.log(
    `ℹ️  Generating ${generatedProducts.length} additional products from the shared demo catalog (public/products/), skipping ${alreadySeededImages.size} images already covered above.`
  );

  // CREATE PRODUCTS WITH IMAGES (FIXED RELATION) — idempotent via upsert
  // so re-running the seed doesn't fail or duplicate products.
  for (const product of products) {
    const created = await prisma.product.upsert({
      where: { slug: product.slug },
      update: {},
      create: {
        ...product,
        images: {
          create: (productImages[product.slug] || []).map((url, i) => ({
            url,
            position: i,
          })),
        },
      },
    });

    console.log('🟢 Created product:', created.name);
  }

  for (const { imageUrl, ...product } of generatedProducts) {
    const created = await prisma.product.upsert({
      where: { slug: product.slug },
      update: {},
      create: {
        ...product,
        images: {
          create: [{ url: imageUrl, position: 0 }],
        },
      },
    });

    console.log('🟢 Created product:', created.name);
  }

  // Coupon — idempotent, so re-running the seed does not fail or reset usage.
  const coupon = await prisma.coupon.upsert({
    where: { code: 'WELCOME10' },
    update: {},
    create: {
      code: 'WELCOME10',
      description: '10% off your first order',
      type: 'percentage',
      value: 10,
      startDate: new Date(),
      endDate: new Date(
        Date.now() + 365 * 24 * 60 * 60 * 1000
      ),
      usageLimit: 1000,
      perUserLimit: 1,
    },
  });

  console.log('✅ Coupon ready:', coupon.code);

  // Pages — upsert by slug, never overwrite edited content.
  const pages = [
    {
      title: 'About Us',
      slug: 'about',
      content: 'Welcome to ZKR Store.',
      isPublished: true,
    },
    {
      title: 'Privacy Policy',
      slug: 'privacy',
      content: 'Your privacy is important.',
      isPublished: true,
    },
    {
      title: 'Terms & Conditions',
      slug: 'terms',
      content: 'By using this site you agree...',
      isPublished: true,
    },
  ];

  for (const page of pages) {
    await prisma.page.upsert({
      where: { slug: page.slug },
      update: {},
      create: page,
    });
  }

  console.log('✅ Pages ready');

  // Disposable browser-audit fixtures. Never enabled by default; the whole
  // seed refuses to run in production. These rows exist only for the CI
  // Playwright audit and never represent real customers, payments or emails.
  if (process.env.SEED_AUDIT_FIXTURES === 'true') {
    const auditAdminPassword = process.env.SEED_ADMIN_PASSWORD;
    if (!auditAdminPassword) {
      throw new Error(
        'SEED_ADMIN_PASSWORD is required when SEED_AUDIT_FIXTURES=true.'
      );
    }

    const auditCustomer = await prisma.user.findUnique({
      where: { email: 'customer@zkrstore.com' },
    });
    if (!auditCustomer) {
      throw new Error(
        'SEED_AUDIT_FIXTURES=true requires the seeded customer account.'
      );
    }

    const auditAdminHash = await bcrypt.hash(auditAdminPassword, 12);
    for (const email of [
      'audit-admin-one@example.invalid',
      'audit-admin-two@example.invalid',
    ]) {
      await prisma.user.upsert({
        where: { email },
        update: {
          role: 'ADMIN',
          status: 'active',
          deletedAt: null,
          emailVerified: new Date(),
        },
        create: {
          email,
          name: email === 'audit-admin-one@example.invalid' ? 'Audit Admin One' : 'Audit Admin Two',
          firstName: 'Audit',
          lastName: email === 'audit-admin-one@example.invalid' ? 'One' : 'Two',
          password: auditAdminHash,
          role: 'ADMIN',
          emailVerified: new Date(),
        },
      });
    }

    const auditCategory = categoryBySlug.get('electronics');
    const auditBrand = brandBySlug.get('nike') ?? null;
    const auditProduct = await prisma.product.findUnique({
      where: { slug: 'iphone-15-pro-max' },
    });
    if (!auditCategory || !auditProduct) {
      throw new Error('Audit fixture base category/product is missing.');
    }

    const variantProduct = await prisma.product.upsert({
      where: { slug: 'audit-variant-sneaker' },
      update: { isActive: true, deletedAt: null },
      create: {
        name: 'Audit Variant Sneaker',
        slug: 'audit-variant-sneaker',
        sku: 'AUDIT-VAR-SNEAKER',
        description: 'Disposable audit product with selectable variants.',
        shortDescription: 'Variant selection test product',
        price: 120,
        compareAtPrice: 140,
        stock: 0,
        categoryId: auditCategory.id,
        brandId: auditBrand?.id ?? null,
        isActive: true,
        isFeatured: false,
        isNew: false,
        isBestSeller: false,
        images: {
          create: [
            {
              url: '/products/nike-airmax.jpg',
              position: 0,
              alt: 'Audit Variant Sneaker',
            },
          ],
        },
        variants: {
          create: [
            {
              name: 'Size 9',
              sku: 'AUDIT-VAR-SNEAKER-9',
              price: 120,
              stock: 5,
              attributes: { size: '9' },
            },
            {
              name: 'Size 10',
              sku: 'AUDIT-VAR-SNEAKER-10',
              price: 125,
              stock: 0,
              attributes: { size: '10' },
            },
          ],
        },
      },
    });

    await prisma.review.upsert({
      where: {
        userId_productId: {
          userId: auditCustomer.id,
          productId: variantProduct.id,
        },
      },
      update: {
        content: 'Comfortable audit sneaker with reliable sizing.',
        rating: 5,
        isApproved: true,
        isVerified: true,
      },
      create: {
        userId: auditCustomer.id,
        productId: variantProduct.id,
        content: 'Comfortable audit sneaker with reliable sizing.',
        rating: 5,
        isApproved: true,
        isVerified: true,
      },
    });

    await prisma.rating.upsert({
      where: {
        userId_productId: {
          userId: auditCustomer.id,
          productId: variantProduct.id,
        },
      },
      update: { value: 5 },
      create: {
        userId: auditCustomer.id,
        productId: variantProduct.id,
        value: 5,
      },
    });

    const shippingAddress = {
      fullName: 'Audit Customer',
      address: '1 Audit Street',
      city: 'Testville',
      postalCode: '10001',
      phone: '555-0100',
    };

    const ensureAuditOrder = async (data: any) => {
      const existing = await prisma.order.findUnique({
        where: { orderNumber: data.orderNumber },
      });
      if (existing) return existing;
      return prisma.order.create({ data });
    };

    // Unpaid order with a live reservation, used for customer cancellation.
    const unpaidOrder = await prisma.order.findUnique({
      where: { orderNumber: 'AUDIT-UNPAID-0001' },
    });
    if (!unpaidOrder) {
      await prisma.$transaction(async (tx: any) => {
        await tx.product.update({
          where: { id: auditProduct.id },
          data: { stock: { decrement: 1 } },
        });
        const created = await tx.order.create({
          data: {
            orderNumber: 'AUDIT-UNPAID-0001',
            userId: auditCustomer.id,
            status: 'PENDING',
            paymentStatus: 'PENDING',
            paymentMethod: 'card',
            subtotal: 1199,
            tax: 119.9,
            shipping: 0,
            total: 1318.9,
            shippingAddress,
            items: {
              create: [
                {
                  productId: auditProduct.id,
                  name: auditProduct.name,
                  sku: auditProduct.sku,
                  quantity: 1,
                  price: 1199,
                  total: 1199,
                },
              ],
            },
            paymentAttempts: {
              create: [
                {
                  userId: auditCustomer.id,
                  idempotencyKey: 'audit-unpaid-0001',
                  amountMinor: 131890,
                  currency: 'USD',
                  status: 'OPEN',
                  stripeSessionId: 'cs_test_audit_unpaid_0001',
                  expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
                },
              ],
            },
          },
        });
        const item = await tx.orderItem.findFirstOrThrow({
          where: { orderId: created.id },
        });
        await tx.inventoryReservation.create({
          data: {
            orderId: created.id,
            orderItemId: item.id,
            productId: auditProduct.id,
            quantity: 1,
            status: 'RESERVED',
          },
        });
      });
    }

    // Paid order for admin fulfillment status + refund validation checks.
    await ensureAuditOrder({
      orderNumber: 'AUDIT-PAID-0001',
      userId: auditCustomer.id,
      status: 'CONFIRMED',
      paymentStatus: 'PAID',
      paymentMethod: 'card',
      paymentId: 'pi_audit_paid_0001',
      subtotal: 250,
      tax: 0,
      shipping: 0,
      total: 250,
      paidAt: new Date(),
      shippingAddress,
      items: {
        create: [
          {
            productId: auditProduct.id,
            name: auditProduct.name,
            sku: auditProduct.sku,
            quantity: 1,
            price: 250,
            total: 250,
          },
        ],
      },
      paymentAttempts: {
        create: [
          {
            userId: auditCustomer.id,
            idempotencyKey: 'audit-paid-0001',
            amountMinor: 25000,
            currency: 'USD',
            status: 'PAID',
            stripePaymentIntentId: 'pi_audit_paid_0001',
          },
        ],
      },
    });

    // Partially refunded order for refund history display.
    await ensureAuditOrder({
      orderNumber: 'AUDIT-PARTIAL-0001',
      userId: auditCustomer.id,
      status: 'CONFIRMED',
      paymentStatus: 'PARTIALLY_REFUNDED',
      paymentMethod: 'card',
      paymentId: 'pi_audit_partial_0001',
      subtotal: 100,
      tax: 10,
      shipping: 0,
      total: 110,
      amountRefundedMinor: 5000,
      paidAt: new Date(),
      shippingAddress,
      items: {
        create: [
          {
            productId: variantProduct.id,
            name: variantProduct.name,
            sku: variantProduct.sku,
            quantity: 1,
            price: 100,
            total: 100,
          },
        ],
      },
      paymentAttempts: {
        create: [
          {
            userId: auditCustomer.id,
            idempotencyKey: 'audit-partial-0001',
            amountMinor: 11000,
            currency: 'USD',
            status: 'PAID',
            stripePaymentIntentId: 'pi_audit_partial_0001',
          },
        ],
      },
      refunds: {
        create: [
          {
            paymentIntentId: 'pi_audit_partial_0001',
            idempotencyKey: 'audit-refund-idem-0001',
            stripeRefundId: 're_audit_partial_0001',
            amountMinor: 5000,
            currency: 'USD',
            status: 'SUCCEEDED',
            reason: 'Audit partial refund',
            refundedAt: new Date(),
          },
        ],
      },
    });

    // Needs-review order.
    await ensureAuditOrder({
      orderNumber: 'AUDIT-REVIEW-0001',
      userId: auditCustomer.id,
      status: 'PENDING',
      paymentStatus: 'PENDING',
      paymentMethod: 'card',
      subtotal: 50,
      tax: 0,
      shipping: 0,
      total: 50,
      needsReview: true,
      needsReviewReason: 'Audit fixture: payment requires manual review',
      shippingAddress,
      items: {
        create: [
          {
            productId: auditProduct.id,
            name: auditProduct.name,
            sku: auditProduct.sku,
            quantity: 1,
            price: 50,
            total: 50,
          },
        ],
      },
      paymentAttempts: {
        create: [
          {
            userId: auditCustomer.id,
            idempotencyKey: 'audit-review-0001',
            amountMinor: 5000,
            currency: 'USD',
            status: 'OPEN',
            stripeSessionId: 'cs_test_audit_review_0001',
            needsReview: true,
            needsReviewReason: 'Audit fixture: payment requires manual review',
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          },
        ],
      },
    });

    // Failed payment order.
    await ensureAuditOrder({
      orderNumber: 'AUDIT-FAILED-0001',
      userId: auditCustomer.id,
      status: 'FAILED',
      paymentStatus: 'FAILED',
      paymentMethod: 'card',
      subtotal: 75,
      tax: 0,
      shipping: 0,
      total: 75,
      shippingAddress,
      items: {
        create: [
          {
            productId: auditProduct.id,
            name: auditProduct.name,
            sku: auditProduct.sku,
            quantity: 1,
            price: 75,
            total: 75,
          },
        ],
      },
      paymentAttempts: {
        create: [
          {
            userId: auditCustomer.id,
            idempotencyKey: 'audit-failed-0001',
            amountMinor: 7500,
            currency: 'USD',
            status: 'FAILED',
            failureCode: 'card_declined',
            lastError: 'Your card was declined.',
          },
        ],
      },
    });

    console.log('✅ Audit fixtures ready (disposable database only).');
  }

  console.log('🎉 Seeding complete!');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });