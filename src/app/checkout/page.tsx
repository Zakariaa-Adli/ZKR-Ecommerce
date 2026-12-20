'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { motion } from 'framer-motion';
import {
  User,
  Mail,
  Phone,
  MapPin,
  Building2,
  Hash,
  Loader2,
  ShieldCheck,
  Lock,
  Truck,
  BadgeCheck,
  HeadphonesIcon,
  ArrowRight,
  ShoppingBag,
  Check,
} from 'lucide-react';
import { SiVisa, SiMastercard, SiPaypal, SiApplepay, SiGooglepay } from 'react-icons/si';
import { toast } from 'sonner';

import { useCartStore } from '@/stores/cart.store';
import { formatPrice } from '@/lib/utils';
import { calculateCartTotalsMinor } from '@/lib/cart-totals';
import { moneyToMinorUnits } from '@/lib/checkout-idempotency';
import {
  clearCheckoutIdempotencyKey,
  getOrCreateCheckoutIdempotencyKeyForItems,
  shouldClearCheckoutIdempotencyKeyOnResult,
} from '@/lib/checkout-client-key';
import { getRecommendedProducts } from '@/services/product.service';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { ProductRecommendations } from '@/components/ecommerce/product-recommendations';

const checkoutSchema = z.object({
  fullName: z.string().min(3, 'Full name is required'),
  email: z.string().email('Invalid email address'),
  phone: z.string().min(8, 'Phone number is required'),
  address: z.string().min(5, 'Address is required'),
  city: z.string().min(2, 'City is required'),
  postalCode: z.string().min(3, 'Postal code is required'),
});

type CheckoutForm = z.infer<typeof checkoutSchema>;

const steps = [
  { label: 'Cart', done: true },
  { label: 'Details', done: false, current: true },
  { label: 'Payment', done: false },
  { label: 'Confirmation', done: false },
];

const paymentIcons = [
  { Icon: SiVisa, label: 'Visa' },
  { Icon: SiMastercard, label: 'Mastercard' },
  { Icon: SiPaypal, label: 'PayPal' },
  { Icon: SiApplepay, label: 'Apple Pay' },
  { Icon: SiGooglepay, label: 'Google Pay' },
];

const trustItems = [
  { icon: Lock, label: '256-bit SSL Secure' },
  { icon: ShieldCheck, label: 'Money Back Guarantee' },
  { icon: Truck, label: 'Fast Delivery' },
  { icon: HeadphonesIcon, label: '24/7 Support' },
];

export default function CheckoutPage() {
  const router = useRouter();

  const items = useCartStore((state) => state.items);
  const clearCart = useCartStore((state) => state.clearCart);

  const [hydrated, setHydrated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [conflictNotice, setConflictNotice] = useState(false);
  const [demoAvailable, setDemoAvailable] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  const totals = useMemo(
    () =>
      calculateCartTotalsMinor(
        items.map((item) => ({
          unitPriceMinor: moneyToMinorUnits(item.price) ?? 0,
          quantity: item.quantity,
        }))
      ),
    [items]
  );

  const subtotal = totals.subtotalMinor / 100;
  const shipping = totals.shippingMinor / 100;
  const tax = totals.taxMinor / 100;
  const total = totals.totalMinor / 100;

  const [recommended, setRecommended] = useState<any[]>([]);

  useEffect(() => {
    getRecommendedProducts(
      items.map((i) => i.productId),
      4
    ).then(setRecommended);
    // Only re-fetch when the set of product ids in the cart changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.map((i) => i.productId).join(',')]);

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<CheckoutForm>({
    resolver: zodResolver(checkoutSchema),
  });

  const onSubmit = async (data: CheckoutForm) => {
    if (items.length === 0) return;

    setLoading(true);

    try {
      const idempotencyKey = await getOrCreateCheckoutIdempotencyKeyForItems(
        items.map((item) => ({
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.quantity,
        }))
      );

      const res = await fetch('/api/checkout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          items: items.map((item) => ({
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.quantity,
          })),
          shippingAddress: {
            fullName: data.fullName,
            email: data.email,
            phone: data.phone,
            address: data.address,
            city: data.city,
            postalCode: data.postalCode,
          },
        }),
      });

      const result = await res.json().catch(() => ({}));

      if (res.ok && result?.url) {
        await clearCheckoutIdempotencyKey();
        setConflictNotice(false);
        clearCart(); // clear BEFORE redirect (safe UX)
        window.location.href = result.url; // Stripe hosted checkout
        return;
      }

      if (res.ok && result?.status === 'paid') {
        await clearCheckoutIdempotencyKey();
        setConflictNotice(false);
        clearCart();
        toast.success('This checkout is already complete.');
        if (result.orderNumber) {
          router.push(`/account/orders/${result.orderNumber}`);
        }
        return;
      }

      if (res.ok && result?.status === 'processing') {
        toast.message(
          result?.message || 'Payment is being confirmed. Check your orders.'
        );
        return;
      }

      if (result?.status === 'needs_review' || result?.code === 'needs_review') {
        await clearCheckoutIdempotencyKey();
        setConflictNotice(false);
        toast.error(
          result?.error || 'This payment needs review. Check your orders for updates.'
        );
        if (result?.orderNumber) {
          router.push(`/account/orders/${result.orderNumber}`);
        }
        return;
      }

      if (result?.code === 'idempotency_conflict') {
        setConflictNotice(true);
        toast.error(
          result?.error || 'This checkout key was used with different details.'
        );
        return;
      }

      // Stripe is not usable in this deployment. Keep the idempotency key
      // and reveal the clearly labeled unpaid demo checkout option instead.
      if (result?.code === 'stripe_mode_invalid') {
        setDemoAvailable(true);
        setConflictNotice(false);
        toast.message(
          'Card payment is unavailable right now. You can place a demo order without payment.'
        );
        return;
      }

      // Network timeouts and uncertain CREATING responses keep the same key so
      // the next submit resolves the existing attempt. Only a terminal outcome
      // starts a fresh checkout key.
      if (shouldClearCheckoutIdempotencyKeyOnResult(result ?? {})) {
        await clearCheckoutIdempotencyKey();
        setConflictNotice(false);
      }

      toast.error(result?.error || 'Something went wrong. Please try again.');
    } catch (err) {
      console.error(err);
      toast.error('Something went wrong. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const onSubmitDemo = async (data: CheckoutForm) => {
    if (items.length === 0) return;

    setLoading(true);

    try {
      const idempotencyKey = await getOrCreateCheckoutIdempotencyKeyForItems(
        items.map((item) => ({
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.quantity,
        }))
      );

      const res = await fetch('/api/checkout/demo', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          items: items.map((item) => ({
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.quantity,
          })),
          shippingAddress: {
            fullName: data.fullName,
            email: data.email,
            phone: data.phone,
            address: data.address,
            city: data.city,
            postalCode: data.postalCode,
          },
        }),
      });

      const result = await res.json().catch(() => ({}));

      if (res.ok && result?.orderNumber) {
        await clearCheckoutIdempotencyKey();
        setConflictNotice(false);
        setDemoAvailable(false);
        clearCart();
        window.location.href = `/checkout/success?order=${encodeURIComponent(
          result.orderNumber
        )}&demo=1`;
        return;
      }

      if (result?.code === 'idempotency_conflict') {
        setConflictNotice(true);
        toast.error(
          result?.error || 'This checkout key was used with different details.'
        );
        return;
      }

      toast.error(result?.error || 'Could not place the demo order. Please try again.');
    } catch (err) {
      console.error(err);
      toast.error('Could not place the demo order. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  if (!hydrated) {
    return (
      <div
        className="max-w-6xl mx-auto py-10 md:py-14 px-4"
        aria-busy="true"
      >
        <div className="mb-8 pb-6 border-b border-border space-y-2">
          <div className="h-10 w-40 rounded-lg bg-muted animate-pulse" />
          <div className="h-4 w-72 max-w-full rounded bg-muted animate-pulse" />
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          <div className="lg:col-span-2 h-80 rounded-xl border border-border bg-card animate-pulse" />
          <div className="h-72 rounded-xl border border-border bg-card animate-pulse" />
        </div>
        <span className="sr-only">Loading checkout...</span>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="min-h-[70vh] flex items-center justify-center px-4">
        <div className="text-center max-w-md rounded-xl border border-border bg-card p-8">
          <div className="mx-auto w-12 h-12 rounded-lg bg-secondary border border-border flex items-center justify-center mb-4">
            <ShoppingBag className="w-5 h-5 text-muted-foreground" />
          </div>
          <h1 className="font-editorial text-3xl text-foreground">Your cart is empty</h1>
          <p className="text-sm text-muted-foreground mt-2">
            Add items from the catalog before proceeding to checkout.
          </p>
          <Button size="lg" className="mt-6" onClick={() => router.push('/products')}>
            Browse catalog
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-6xl mx-auto py-10 md:py-14 px-4">
      <div className="mb-8 pb-6 border-b border-border">
        <h1 className="font-editorial text-4xl text-foreground">Checkout</h1>
        <p className="text-muted-foreground text-sm mt-1">
          {demoAvailable
            ? 'Enter your shipping details to place a demo order. No payment will be charged.'
            : 'Enter your shipping details before continuing to Stripe payment.'}
        </p>
      </div>

      {/* PROGRESS INDICATOR */}
      <div className="flex items-center mb-10 max-w-2xl">
        {steps.map((step, i) => (
          <div key={step.label} className="flex items-center flex-1 last:flex-none">
            <div className="flex flex-col items-center gap-1.5">
              <div
                className={`h-8 w-8 rounded-full flex items-center justify-center text-xs font-semibold border transition-colors ${
                  step.done
                    ? 'bg-primary border-primary text-primary-foreground'
                    : step.current
                    ? 'border-primary text-primary bg-primary/10'
                    : 'border-border text-muted-foreground bg-background'
                }`}
              >
                {step.done ? <Check className="w-4 h-4" /> : i + 1}
              </div>
              <span
                className={`text-xs font-medium whitespace-nowrap ${
                  step.current ? 'text-foreground' : 'text-muted-foreground'
                }`}
              >
                {step.label}
              </span>
            </div>
            {i < steps.length - 1 && (
              <div
                className={`h-px flex-1 mx-2 mb-5 transition-colors ${
                  step.done ? 'bg-primary' : 'bg-border'
                }`}
              />
            )}
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        {/* LEFT: FORM */}
        <div className="lg:col-span-2 space-y-6">
          <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
            <Card className="border-border/60">
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <User className="w-4 h-4 text-primary" />
                  Contact Information
                </CardTitle>
              </CardHeader>

              <CardContent className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="checkout-fullName">Full name</Label>
                  <Input
                    id="checkout-fullName"
                    icon={<User className="w-4 h-4" />}
                    autoComplete="name"
                    {...register('fullName')}
                    placeholder="Jane Doe"
                    error={!!errors.fullName}
                    aria-invalid={!!errors.fullName}
                    aria-describedby={errors.fullName ? 'checkout-fullName-error' : undefined}
                  />
                  {errors.fullName && (
                    <p id="checkout-fullName-error" role="alert" className="text-xs text-accent">
                      {errors.fullName.message}
                    </p>
                  )}
                </div>

                <div className="grid sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="checkout-email">Email</Label>
                    <Input
                      id="checkout-email"
                      icon={<Mail className="w-4 h-4" />}
                      type="email"
                      autoComplete="email"
                      {...register('email')}
                      placeholder="you@example.com"
                      error={!!errors.email}
                      aria-invalid={!!errors.email}
                      aria-describedby={errors.email ? 'checkout-email-error' : undefined}
                    />
                    {errors.email && (
                      <p id="checkout-email-error" role="alert" className="text-xs text-accent">
                        {errors.email.message}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="checkout-phone">Phone</Label>
                    <Input
                      id="checkout-phone"
                      icon={<Phone className="w-4 h-4" />}
                      type="tel"
                      autoComplete="tel"
                      {...register('phone')}
                      placeholder="+1 (555) 000-0000"
                      error={!!errors.phone}
                      aria-invalid={!!errors.phone}
                      aria-describedby={errors.phone ? 'checkout-phone-error' : undefined}
                    />
                    {errors.phone && (
                      <p id="checkout-phone-error" role="alert" className="text-xs text-accent">
                        {errors.phone.message}
                      </p>
                    )}
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card className="border-border/60">
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <MapPin className="w-4 h-4 text-primary" />
                  Shipping Address
                </CardTitle>
              </CardHeader>

              <CardContent className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="checkout-address">Street address</Label>
                  <Input
                    id="checkout-address"
                    icon={<MapPin className="w-4 h-4" />}
                    autoComplete="street-address"
                    {...register('address')}
                    placeholder="123 Market Street, Apt 4B"
                    error={!!errors.address}
                    aria-invalid={!!errors.address}
                    aria-describedby={errors.address ? 'checkout-address-error' : undefined}
                  />
                  {errors.address && (
                    <p id="checkout-address-error" role="alert" className="text-xs text-accent">
                      {errors.address.message}
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="checkout-city">City</Label>
                    <Input
                      id="checkout-city"
                      icon={<Building2 className="w-4 h-4" />}
                      autoComplete="address-level2"
                      {...register('city')}
                      placeholder="San Francisco"
                      error={!!errors.city}
                      aria-invalid={!!errors.city}
                      aria-describedby={errors.city ? 'checkout-city-error' : undefined}
                    />
                    {errors.city && (
                      <p id="checkout-city-error" role="alert" className="text-xs text-accent">
                        {errors.city.message}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="checkout-postalCode">Postal code</Label>
                    <Input
                      id="checkout-postalCode"
                      icon={<Hash className="w-4 h-4" />}
                      autoComplete="postal-code"
                      {...register('postalCode')}
                      placeholder="94103"
                      error={!!errors.postalCode}
                      aria-invalid={!!errors.postalCode}
                      aria-describedby={errors.postalCode ? 'checkout-postalCode-error' : undefined}
                    />
                    {errors.postalCode && (
                      <p id="checkout-postalCode-error" role="alert" className="text-xs text-accent">
                        {errors.postalCode.message}
                      </p>
                    )}
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* TRUST STRIP */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {trustItems.map((t) => (
                <div
                  key={t.label}
                  className="flex flex-col items-center text-center gap-2 rounded-2xl border border-border/60 bg-secondary/40 p-4"
                >
                  <t.icon className="w-4 h-4 text-primary" />
                  <span className="text-[11px] text-muted-foreground leading-tight">{t.label}</span>
                </div>
              ))}
            </div>

            {conflictNotice && (
              <div
                role="alert"
                className="rounded-xl border border-accent/40 bg-accent/5 p-4 space-y-3 text-sm"
              >
                <p className="font-medium text-foreground">
                  These checkout details differ from the checkout already started.
                </p>
                <p className="text-muted-foreground">
                  Check your existing orders first. If you still want a fresh checkout, start it explicitly below. Your previous order was not changed by this message.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => router.push('/account/orders')}
                  >
                    Check my orders
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={async () => {
                      await clearCheckoutIdempotencyKey();
                      setConflictNotice(false);
                      toast.message('Fresh checkout ready. Submit again to start it.');
                    }}
                  >
                    Start a fresh checkout
                  </Button>
                </div>
              </div>
            )}

            {demoAvailable && (
              <div
                role="status"
                className="rounded-xl border border-primary/30 bg-primary/5 p-4 space-y-3"
              >
                <p className="font-medium text-foreground">
                  Demo checkout available — no payment
                </p>
                <p className="text-sm text-muted-foreground">
                  Card payments are not enabled on this deployment right now.
                  You can place a clearly labeled demo order using the details
                  above. No money is charged. The order is saved unpaid in your
                  account and can be tracked here and in the store admin.
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="lg"
                  className="w-full"
                  disabled={loading}
                  onClick={handleSubmit(onSubmitDemo)}
                >
                  {loading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Placing demo order...
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="w-4 h-4" />
                      Place demo order (no payment)
                    </>
                  )}
                </Button>
              </div>
            )}

            <Button
              type="submit"
              size="xl"
              className="w-full"
              disabled={loading}
              loading={loading}
            >
              {loading ? (
                demoAvailable
                  ? 'Placing demo order...'
                  : 'Redirecting to secure payment...'
              ) : (
                <>
                  {demoAvailable ? 'Try card payment again' : 'Continue to Secure Payment'}
                  <ArrowRight className="w-5 h-5 transition-transform group-hover:translate-x-1" />
                </>
              )}
            </Button>

                        {!demoAvailable && (
              <p className="text-center text-xs text-muted-foreground flex items-center justify-center gap-1.5">
                <Lock className="w-3 h-3" /> Payment is completed on Stripe&apos;s secure, PCI-compliant checkout page.
              </p>
            )}
          </form>
        </div>

        {/* RIGHT: SUMMARY */}
        <div className="lg:col-span-1">
          <Card className="sticky top-24 border-border/60 overflow-hidden">
            <CardHeader>
              <CardTitle className="text-lg">Order Summary</CardTitle>
            </CardHeader>

            <CardContent className="space-y-4">
              <div className="space-y-3 max-h-64 overflow-y-auto pr-1">
                {items.map((item) => (
                  <div key={item.id} className="flex items-center justify-between gap-3 text-sm">
                    <span className="text-foreground/90 line-clamp-1">
                      {item.name} <span className="text-muted-foreground">× {item.quantity}</span>
                    </span>
                    <span className="font-medium text-foreground shrink-0">
                      {formatPrice(item.price * item.quantity)}
                    </span>
                  </div>
                ))}
              </div>

              <div className="border-t border-border pt-4 space-y-2.5 text-sm">
                <div className="flex justify-between text-muted-foreground">
                  <span>Subtotal</span>
                  <span className="text-foreground">{formatPrice(subtotal)}</span>
                </div>

                <div className="flex justify-between text-muted-foreground">
                  <span>Shipping</span>
                  <span className="text-foreground">
                    {shipping === 0 ? 'Free' : formatPrice(shipping)}
                  </span>
                </div>

                <div className="flex justify-between text-muted-foreground">
                  <span>Estimated tax</span>
                  <span className="text-foreground">{formatPrice(tax)}</span>
                </div>

                <div className="border-t border-border pt-3 flex justify-between items-baseline">
                  <span className="font-semibold text-foreground">Total</span>
                  <span className="text-xl font-bold text-warm">{formatPrice(total)}</span>
                </div>
              </div>

              <div className="flex items-center gap-2 rounded-xl bg-secondary/50 border border-border/60 px-3 py-2.5">
                <BadgeCheck className="w-4 h-4 text-primary shrink-0" />
                <p className="text-xs text-muted-foreground">
                  Estimated delivery in <span className="text-foreground font-medium">3–5 business days</span>
                </p>
              </div>

              {!demoAvailable ? (
                <>
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                    {paymentIcons.map(({ Icon, label }) => (
                      <div
                        key={label}
                        role="img"
                        aria-label={label}
                        title={label}
                        className="h-8 w-12 rounded-lg bg-secondary/60 border border-border/60 flex items-center justify-center text-muted-foreground"
                      >
                        <Icon className="w-4 h-4" aria-hidden="true" />
                      </div>
                    ))}
                  </div>

                  <p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground pt-1">
                    <Lock className="w-3 h-3" />
                    Secure Stripe Checkout
                  </p>
                </>
              ) : (
                <p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground pt-1">
                  <ShieldCheck className="w-3 h-3" /> Demo order — no payment collected
                </p>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      <div className="mt-14">
        <ProductRecommendations
          title="Complete your order"
          subtitle="A few things that pair well with your cart"
          products={recommended}
          compact
        />
      </div>
    </div>
  );
}
