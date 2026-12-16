'use client'

import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { Suspense, useEffect, useState } from 'react'
import { useSession } from 'next-auth/react'
import Header from '../components/Header'
import { useCart } from '../components/CartProvider'
import { trackEvent } from '@/lib/analytics'

function SuccessContent() {
  const searchParams = useSearchParams()
  const orderId = searchParams.get('orderId')
  const { data: session } = useSession()
  const { clearCart } = useCart()
  const [deliveryEta, setDeliveryEta] = useState('')

  useEffect(() => {
    if (orderId) {
      trackEvent('purchase', { transaction_id: orderId, currency: 'INR' })
      fetch(`/api/track-order?id=${encodeURIComponent(orderId)}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => setDeliveryEta(String(data?.delivery_eta || '')))
        .catch(() => {})
    }
    clearCart()
  }, [clearCart, orderId])

  const etaLabel = deliveryEta
    ? new Date(deliveryEta).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })
    : ''

  return (
    <>
      <Header />
      <main className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
        <div className="w-full max-w-md bg-white rounded-2xl shadow-lg p-8 text-center">
          <div className="w-16 h-16 bg-green-100 text-green-600 rounded-full flex items-center justify-center mx-auto mb-4">
            <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
          </div>
          <h1 className="text-2xl font-black mb-2">Payment Successful</h1>
          <p className="text-gray-600 mb-6">Thank you for your order.</p>

          {orderId && (
            <p className={`text-sm text-gray-500 ${etaLabel ? 'mb-2' : 'mb-6'}`}>
              Order ID: <span className="font-bold text-gray-900">#{orderId}</span>
            </p>
          )}

          {etaLabel && (
            <p className="text-sm text-green-700 font-semibold mb-6">
              Estimated delivery: {etaLabel}
            </p>
          )}

          <div className="space-y-3">
            <Link
              href={`/track-order?id=${orderId}&email=${encodeURIComponent(session?.user?.email || '')}`}
              className="block w-full bg-black hover:bg-red-600 text-white font-bold py-3 rounded-full transition"
            >
              Track Order
            </Link>
            <Link
              href="/"
              className="block w-full border border-gray-300 hover:border-red-600 text-gray-700 font-bold py-3 rounded-full transition"
            >
              Continue Shopping
            </Link>
          </div>
        </div>
      </main>
    </>
  )
}

export default function OrderSuccessPage() {
  return (
    <Suspense
      fallback={
        <main className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
          <p className="text-gray-500">Loading...</p>
        </main>
      }
    >
      <SuccessContent />
    </Suspense>
  )
}
