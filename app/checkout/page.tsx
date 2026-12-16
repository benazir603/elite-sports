'use client'

import { useEffect, useRef, useState } from 'react'
import { useSession, signIn } from 'next-auth/react'
import Header from '../components/Header'
import { useCart } from '../components/CartProvider'
import { trackEvent } from '@/lib/analytics'

export default function CheckoutPage() {
  const { cart, cartTotal, clearCart, refreshStock, stockIssues } = useCart()
  const [form, setForm] = useState({
    firstName: '',
    lastName: '',
    email: '',
    phone: '',
    address: '',
    city: '',
    state: '',
    postcode: '',
    country: 'IN',
  })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [savedCustomer, setSavedCustomer] = useState<any>(null)
  const [fulfilment, setFulfilment] = useState<'delivery' | 'pickup'>('delivery')
  const [shippingQuote, setShippingQuote] = useState<{ charge: number; courier: number; packaging: number; zoneLabel: string; courierName?: string; etaDays?: string } | null>(null)
  const [paymentMethod, setPaymentMethod] = useState<'razorpay' | 'cod'>('razorpay')
  const [codConfirmOpen, setCodConfirmOpen] = useState(false)
  const { data: session, status } = useSession()
  const checkoutTracked = useRef(false)

  useEffect(() => {
    if (window.localStorage.getItem('elite-fulfilment') === 'pickup') {
      setFulfilment('pickup')
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      if (fulfilment !== 'delivery' || cart.length === 0 || !form.state.trim() || !/^\d{6}$/.test(form.postcode.trim())) {
        setShippingQuote(null)
        return
      }
      fetch('/api/shipping-quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cart, state: form.state, postcode: form.postcode, paymentMethod }),
        signal: controller.signal,
      })
        .then((res) => res.json())
        .then((data) => {
          if (typeof data?.charge === 'number') {
            setShippingQuote({ charge: data.charge, courier: data.courier ?? data.charge, packaging: data.packaging ?? 0, zoneLabel: data.zoneLabel, courierName: data.courierName, etaDays: data.etaDays })
          } else {
            setShippingQuote(null)
          }
        })
        .catch(() => {})
    }, 400)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [fulfilment, cart, form.state, form.postcode, paymentMethod])

  function changeFulfilment(method: 'delivery' | 'pickup') {
    setFulfilment(method)
    window.localStorage.setItem('elite-fulfilment', method)
  }

  useEffect(() => {
    if (!checkoutTracked.current && cart.length > 0) {
      checkoutTracked.current = true
      trackEvent('begin_checkout', {
        value: cartTotal,
        currency: 'INR',
        items: cart.map((item) => ({ item_id: item.id, item_name: item.name, quantity: item.qty, price: item.price })),
      })
    }
  }, [cart, cartTotal])

  useEffect(() => {
    if (session?.user) {
      const fullName = session.user.name || ''
      const [first, ...rest] = fullName.split(' ')
      const last = rest.join(' ')
      setForm((prev) => ({
        ...prev,
        firstName: prev.firstName || first || '',
        lastName: prev.lastName || last || '',
        email: prev.email || session.user?.email || '',
      }))

      fetch('/api/account', { cache: 'no-store' })
        .then((res) => res.json())
        .then((data) => {
          setSavedCustomer(data?.customer || null)
          const s = data?.customer?.shipping
          if (!s) return
          setForm((prev) => ({
            ...prev,
            firstName: prev.firstName || s.first_name || '',
            lastName: prev.lastName || s.last_name || '',
            phone: prev.phone || s.phone || '',
            address: prev.address || s.address_1 || '',
            city: prev.city || s.city || '',
            state: prev.state || s.state || '',
            postcode: prev.postcode || s.postcode || '',
            country: prev.country || s.country || 'IN',
          }))
        })
        .catch(() => {})
    }
  }, [session])

  function useSavedAddress() {
    const s = savedCustomer?.shipping
    if (!s) return
    setForm({
      firstName: s.first_name || '',
      lastName: s.last_name || '',
      email: session?.user?.email || '',
      phone: s.phone || '',
      address: s.address_1 || '',
      city: s.city || '',
      state: s.state || '',
      postcode: s.postcode || '',
      country: s.country || 'IN',
    })
  }

  function formatMoney(amount: number) {
    return '₹' + amount.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  }

  function estimatedDelivery(etaDays?: string): string {
    const days = Number.parseInt(etaDays || '', 10)
    if (!Number.isFinite(days)) return ''
    const date = new Date()
    date.setDate(date.getDate() + days)
    return date.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })
  }

  function updateField(key: keyof typeof form, value: string) {
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (cart.length === 0) return
    if (paymentMethod === 'cod' && fulfilment === 'delivery') {
      setCodConfirmOpen(true)
      return
    }
    void placeOrder()
  }

  async function placeOrder() {
    if (cart.length === 0) return
    setCodConfirmOpen(false)
    setLoading(true)
    setError('')
    try {
      // Re-check live stock before placing the order; clamps stale cart quantities.
      await refreshStock()
      const res = await fetch('/api/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cart, customer: form, fulfilment, paymentMethod }),
      })
      const data = await res.json()
      if (!res.ok) {
        if (res.status === 409) await refreshStock()
        throw new Error(data.error || 'Order failed')
      }
      if (data.cod) {
        clearCart()
        window.location.href = `/order-success?orderId=${data.orderId}`
        return
      }
      await openRazorpayCheckout(data)
    } catch (err: any) {
      setError(err.message || 'Something went wrong')
    } finally {
      setLoading(false)
    }
  }

  function loadRazorpayScript(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (document.getElementById('razorpay-script')) {
        resolve()
        return
      }
      const script = document.createElement('script')
      script.id = 'razorpay-script'
      script.src = 'https://checkout.razorpay.com/v1/checkout.js'
      script.onload = () => resolve()
      script.onerror = () => reject(new Error('Failed to load Razorpay checkout'))
      document.body.appendChild(script)
    })
  }

  async function openRazorpayCheckout(data: {
    key: string
    amount: number
    currency: string
    razorpayOrderId: string
    orderId: number
  }) {
    await loadRazorpayScript()
    const options = {
      key: data.key,
      amount: data.amount,
      currency: data.currency,
      name: 'Elite Sports',
      description: `Order #${data.orderId}`,
      order_id: data.razorpayOrderId,
      prefill: {
        name: `${form.firstName} ${form.lastName}`.trim(),
        email: form.email,
        contact: form.phone,
      },
      handler: async (response: any) => {
        try {
          const verifyRes = await fetch('/api/razorpay/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_order_id: response.razorpay_order_id,
              razorpay_signature: response.razorpay_signature,
              orderId: data.orderId,
            }),
          })
          const verifyData = await verifyRes.json()
          if (!verifyRes.ok) throw new Error(verifyData.error || 'Payment verification failed')
          clearCart()
          window.location.href = `/order-success?orderId=${data.orderId}`
        } catch (err: any) {
          setError(err.message || 'Payment verification failed')
        }
      },
      theme: { color: '#dc2626' },
      modal: {
        ondismiss: () => setLoading(false),
      },
    }

    const razorpay = new (window as any).Razorpay(options)
    razorpay.open()
  }

  if (status === 'loading') {
    return (
      <>
        <Header />
        <main className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
          <p className="text-gray-500">Loading...</p>
        </main>
      </>
    )
  }

  if (status === 'unauthenticated') {
    return (
      <>
        <Header />
        <main className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
          <div className="w-full max-w-md bg-white rounded-2xl shadow-lg p-8 text-center">
            <h1 className="text-2xl font-black mb-4">Sign in to checkout</h1>
            <p className="text-gray-600 mb-6">Please sign in to continue placing your order.</p>
            <button
              type="button"
              onClick={() => signIn('google', { callbackUrl: '/checkout' })}
              className="w-full flex items-center justify-center gap-3 bg-white border border-gray-300 hover:border-red-600 text-gray-700 font-bold py-3 rounded-full transition"
            >
              <svg className="w-5 h-5" viewBox="0 0 24 24">
                <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
                <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
                <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
                <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
              </svg>
              Continue with Google
            </button>
            <div className="relative my-5">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-gray-200" />
              </div>
              <div className="relative flex justify-center text-sm">
                <span className="bg-white px-2 text-gray-500">or</span>
              </div>
            </div>
            <a
              href="/account?redirect=/checkout"
              className="block w-full bg-black hover:bg-red-600 text-white font-bold py-3 rounded-full transition"
            >
              Log in with Email
            </a>
            <p className="mt-6 text-sm text-gray-500">
              <a href="/cart" className="text-red-600 font-semibold hover:underline">Return to cart</a>
            </p>
          </div>
        </main>
      </>
    )
  }

  return (
    <>
      <Header />
      <main className="min-h-screen bg-gray-50 py-12">
        <div className="max-w-7xl mx-auto px-4 grid lg:grid-cols-2 gap-8">
          <div className="bg-white p-6 rounded-2xl shadow-sm">
            <h1 className="text-2xl font-black uppercase tracking-tight mb-6">Checkout</h1>

            <fieldset className="mb-6">
              <legend className="text-xs font-bold uppercase tracking-wide text-gray-500 mb-2">Fulfilment method</legend>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className={`flex items-start gap-3 rounded-lg border p-3 cursor-pointer transition ${fulfilment === 'delivery' ? 'border-red-600 bg-red-50 ring-1 ring-red-200' : 'border-gray-300 bg-white hover:border-red-500'}`}>
                  <input
                    type="radio"
                    name="checkout-fulfilment"
                    value="delivery"
                    checked={fulfilment === 'delivery'}
                    onChange={() => changeFulfilment('delivery')}
                    className="mt-0.5 accent-red-600"
                  />
                  <span>
                    <span className="block text-sm font-semibold text-gray-900">Home Delivery</span>
                    <span className="block text-xs text-gray-500 mt-0.5">Shipped across India</span>
                  </span>
                </label>
                <label className={`flex items-start gap-3 rounded-lg border p-3 cursor-pointer transition ${fulfilment === 'pickup' ? 'border-red-600 bg-red-50 ring-1 ring-red-200' : 'border-gray-300 bg-white hover:border-red-500'}`}>
                  <input
                    type="radio"
                    name="checkout-fulfilment"
                    value="pickup"
                    checked={fulfilment === 'pickup'}
                    onChange={() => changeFulfilment('pickup')}
                    className="mt-0.5 accent-red-600"
                  />
                  <span>
                    <span className="block text-sm font-semibold text-gray-900">Customer Pickup</span>
                    <span className="block text-xs text-gray-500 mt-0.5">Collect from our Chennai store — no shipping address needed</span>
                  </span>
                </label>
              </div>
            </fieldset>

            {fulfilment === 'pickup' && (
              <div className="border border-gray-200 bg-gray-50 rounded-xl p-4 mb-6">
                <p className="text-sm font-semibold text-gray-900">Pickup location</p>
                <p className="text-sm text-gray-600">Elite Sports, Selaiyur, Chennai — we will contact you when your order is ready for collection.</p>
              </div>
            )}

            {fulfilment === 'delivery' && savedCustomer?.shipping && (savedCustomer.shipping.address_1 || savedCustomer.shipping.city) && (
              <div className="border border-red-200 bg-red-50 rounded-xl p-4 mb-6">
                <p className="text-xs font-bold uppercase tracking-wide text-red-600 mb-2">Saved Delivery Address</p>
                <p className="text-sm text-gray-800 font-semibold">
                  {savedCustomer.shipping.first_name} {savedCustomer.shipping.last_name}
                </p>
                <p className="text-sm text-gray-600">
                  {savedCustomer.shipping.address_1}{savedCustomer.shipping.address_2 ? `, ${savedCustomer.shipping.address_2}` : ''}, {savedCustomer.shipping.city}, {savedCustomer.shipping.state} {savedCustomer.shipping.postcode}
                </p>
                <p className="text-sm text-gray-600 mb-3">{savedCustomer.shipping.phone}</p>
                <button
                  type="button"
                  onClick={useSavedAddress}
                  className="bg-black hover:bg-red-600 text-white text-sm font-bold py-2 px-4 rounded-full transition"
                >
                  Deliver to this address
                </button>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <input
                  required
                  type="text"
                  value={form.firstName}
                  onChange={(e) => updateField('firstName', e.target.value)}
                  placeholder="First name"
                  className="w-full px-4 py-3 border rounded-lg focus:outline-none focus:border-red-600"
                />
                <input
                  required
                  type="text"
                  value={form.lastName}
                  onChange={(e) => updateField('lastName', e.target.value)}
                  placeholder="Last name"
                  className="w-full px-4 py-3 border rounded-lg focus:outline-none focus:border-red-600"
                />
              </div>
              <input
                required
                type="email"
                value={form.email}
                onChange={(e) => updateField('email', e.target.value)}
                placeholder="Email"
                className="w-full px-4 py-3 border rounded-lg focus:outline-none focus:border-red-600"
              />
              <input
                required
                type="tel"
                value={form.phone}
                onChange={(e) => updateField('phone', e.target.value)}
                placeholder="Phone"
                className="w-full px-4 py-3 border rounded-lg focus:outline-none focus:border-red-600"
              />
              {fulfilment === 'delivery' && (
                <>
                  <textarea
                    required
                    value={form.address}
                    onChange={(e) => updateField('address', e.target.value)}
                    placeholder="Address"
                    className="w-full px-4 py-3 border rounded-lg focus:outline-none focus:border-red-600"
                    rows={3}
                  />
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <input
                      required
                      type="text"
                      value={form.city}
                      onChange={(e) => updateField('city', e.target.value)}
                      placeholder="City"
                      className="w-full px-4 py-3 border rounded-lg focus:outline-none focus:border-red-600"
                    />
                    <input
                      required
                      type="text"
                      value={form.state}
                      onChange={(e) => updateField('state', e.target.value)}
                      placeholder="State"
                      className="w-full px-4 py-3 border rounded-lg focus:outline-none focus:border-red-600"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <input
                      required
                      type="text"
                      value={form.postcode}
                      onChange={(e) => updateField('postcode', e.target.value)}
                      placeholder="Postcode"
                      className="w-full px-4 py-3 border rounded-lg focus:outline-none focus:border-red-600"
                    />
                    <input
                      required
                      type="text"
                      value={form.country}
                      onChange={(e) => updateField('country', e.target.value)}
                      placeholder="Country"
                      className="w-full px-4 py-3 border rounded-lg focus:outline-none focus:border-red-600"
                    />
                  </div>
                </>
              )}
              {fulfilment === 'delivery' && (
                <fieldset className="pt-2">
                  <legend className="text-xs font-bold uppercase tracking-wide text-gray-500 mb-2">Payment method</legend>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className={`flex items-start gap-3 rounded-lg border p-3 cursor-pointer transition ${paymentMethod === 'razorpay' ? 'border-red-600 bg-red-50 ring-1 ring-red-200' : 'border-gray-300 bg-white hover:border-red-500'}`}>
                      <input
                        type="radio"
                        name="checkout-payment"
                        value="razorpay"
                        checked={paymentMethod === 'razorpay'}
                        onChange={() => setPaymentMethod('razorpay')}
                        className="mt-0.5 accent-red-600"
                      />
                      <span>
                        <span className="block text-sm font-semibold text-gray-900">Pay Online</span>
                        <span className="block text-xs text-gray-500 mt-0.5">Cards, UPI, NetBanking via Razorpay</span>
                      </span>
                    </label>
                    <label className={`flex items-start gap-3 rounded-lg border p-3 cursor-pointer transition ${paymentMethod === 'cod' ? 'border-red-600 bg-red-50 ring-1 ring-red-200' : 'border-gray-300 bg-white hover:border-red-500'}`}>
                      <input
                        type="radio"
                        name="checkout-payment"
                        value="cod"
                        checked={paymentMethod === 'cod'}
                        onChange={() => setPaymentMethod('cod')}
                        className="mt-0.5 accent-red-600"
                      />
                      <span>
                        <span className="block text-sm font-semibold text-gray-900">Cash on Delivery</span>
                        <span className="block text-xs text-gray-500 mt-0.5">Pay the courier when your order arrives</span>
                      </span>
                    </label>
                  </div>
                </fieldset>
              )}
              {error && <p className="text-red-600 text-sm font-semibold">{error}</p>}
              <button
                type="submit"
                disabled={loading || cart.length === 0}
                className="w-full bg-black hover:bg-red-600 text-white font-bold py-3 rounded-full transition disabled:opacity-50"
              >
                {loading ? 'Placing order...' : paymentMethod === 'cod' && fulfilment === 'delivery' ? 'Place Order (Pay on Delivery)' : 'Proceed to Payment'}
              </button>
            </form>
          </div>

          <div className="bg-white p-6 rounded-2xl shadow-sm h-fit">
            <h2 className="font-bold text-lg mb-4">Order Summary</h2>
            {cart.length === 0 ? (
              <p className="text-gray-500">Your cart is empty. Add some products before checkout.</p>
            ) : (
              <>
                {cart.map((item) => (
                  <div key={item.key} className="flex gap-4 mb-4">
                    <img
                      src={item.image}
                      alt={item.name}
                      className="w-16 h-16 object-contain rounded-lg bg-gray-50 p-1"
                      onError={(e) => {
                        e.currentTarget.src = `https://placehold.co/100x100/eeeeee/333333?text=${encodeURIComponent(item.name)}`
                      }}
                    />
                    <div className="flex-1">
                      <p className="font-semibold">{item.name}</p>
                      {item.variation && <p className="text-gray-500 text-sm">{Object.entries(item.variation).map(([name, value]) => `${name}: ${value}`).join(' · ')}</p>}
                      <p className="text-gray-500 text-sm">Qty: {item.qty}</p>
                      {stockIssues[item.key] && <p className="text-red-600 text-sm font-semibold">{stockIssues[item.key]}</p>}
                      <p className="font-bold text-red-600">{formatMoney(item.price * item.qty)}</p>
                    </div>
                  </div>
                ))}
                <div className="border-t pt-4 space-y-1">
                  <div className="flex justify-between text-sm text-gray-600">
                    <span>Subtotal</span>
                    <span>{formatMoney(cartTotal)}</span>
                  </div>
                  <div className="flex justify-between text-sm text-gray-600">
                    <span>Shipping{shippingQuote ? ` (${shippingQuote.zoneLabel})` : ''}</span>
                    <span>
                      {fulfilment === 'pickup'
                        ? 'Free'
                        : shippingQuote
                          ? formatMoney(shippingQuote.charge)
                          : 'Enter PIN code & state'}
                    </span>
                  </div>
                  {fulfilment === 'delivery' && shippingQuote && (
                    <p className="text-xs text-gray-400 text-right">
                      Courier {formatMoney(shippingQuote.courier)} + Packaging {formatMoney(shippingQuote.packaging)}
                      {shippingQuote.courierName ? ` · ${shippingQuote.courierName}` : ''}
                      {shippingQuote.etaDays ? ` · ~${shippingQuote.etaDays} day${shippingQuote.etaDays === '1' ? '' : 's'}` : ''}
                    </p>
                  )}
                  {fulfilment === 'delivery' && estimatedDelivery(shippingQuote?.etaDays) && (
                    <div className="flex justify-between text-sm text-green-700 font-semibold">
                      <span>Estimated delivery</span>
                      <span>{estimatedDelivery(shippingQuote?.etaDays)}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-lg font-black pt-1">
                    <span>Total</span>
                    <span>{formatMoney(cartTotal + (fulfilment === 'delivery' ? shippingQuote?.charge || 0 : 0))}</span>
                  </div>
                </div>
                <p className="text-sm text-gray-500 mt-2">
                  {fulfilment === 'pickup' ? 'Fulfilment: Customer pickup — Chennai store' : 'Fulfilment: Home delivery — final shipping is confirmed at payment'}
                </p>
              </>
            )}
          </div>
        </div>
      </main>
      {codConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4">
          <div className="w-full max-w-md bg-white rounded-2xl shadow-xl p-6">
            <h2 className="text-lg font-black mb-2">Confirm Cash on Delivery</h2>
            <p className="text-sm text-gray-600 mb-1">
              You are about to place this order with <span className="font-semibold">Cash on Delivery</span>.
            </p>
            <p className="text-sm text-gray-600 mb-4">
              Please keep <span className="font-semibold text-gray-900">{formatMoney(cartTotal + (shippingQuote?.charge || 0))}</span> ready in cash when the courier arrives. Orders refused at delivery may affect COD availability on future orders.
            </p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setCodConfirmOpen(false)}
                className="flex-1 border border-gray-300 hover:border-red-600 text-gray-700 font-bold py-3 rounded-full transition"
              >
                Go Back
              </button>
              <button
                type="button"
                onClick={() => void placeOrder()}
                className="flex-1 bg-black hover:bg-red-600 text-white font-bold py-3 rounded-full transition"
              >
                Confirm Order
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
