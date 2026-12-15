import { NextRequest, NextResponse } from 'next/server'
import { getOrderById, getOrders, updateOrder } from '@/lib/woocommerce'

// Shiprocket pushes AWB status updates here. Configure the webhook URL in
// Shiprocket → Settings → Webhooks with ?token= matching
// SHIPROCKET_WEBHOOK_TOKEN so random pushes are ignored.
interface ShiprocketWebhookPayload {
  awb?: string
  current_status?: string
  current_status_id?: number | string
  shipment_status?: string
  shipment_status_id?: number | string
  order_id?: string // "WC-<woo order id>"
  etd?: string
}

export async function POST(request: NextRequest) {
  // Shiprocket's webhook form sends the token as an x-api-key header;
  // ?token= is kept as a fallback.
  const token = request.headers.get('x-api-key') || request.nextUrl.searchParams.get('token') || ''
  const secret = process.env.SHIPROCKET_WEBHOOK_TOKEN
  if (!secret || token !== secret) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const payload = (await request.json()) as ShiprocketWebhookPayload
    const awb = String(payload.awb || '')
    // shipment_status_id is the overall shipment code (7 delivered, 8
    // cancelled...); current_status_id is the individual scan event code.
    const statusId = Number(payload.shipment_status_id ?? payload.current_status_id)
    if (!awb || !Number.isFinite(statusId)) {
      // Acknowledge malformed/sample payloads — Shiprocket's panel test
      // treats non-2xx as an unreachable endpoint.
      return NextResponse.json({ received: true, ignored: 'invalid-payload' })
    }

    // Shiprocket echoes the order id we passed ("WC-<id>") — but fall back to
    // scanning recent orders when the payload only has its internal id.
    let wooOrderId = Number(String(payload.order_id || '').replace(/^WC-/i, ''))
    if (!Number.isSafeInteger(wooOrderId) || wooOrderId <= 0) {
      const recent = await getOrders({ per_page: 50, orderby: 'date', order: 'desc' })
      const match = recent.find((order) =>
        (order.meta_data || []).some(
          (m) =>
            (m.key === 'tracking_number' && String(m.value) === awb) ||
            (m.key === '_shiprocket_order_id' && String(m.value) === String(payload.order_id))
        )
      )
      wooOrderId = match?.id || 0
    }
    if (!wooOrderId) {
      // Test payloads and updates for shipments we didn't create — ack and skip.
      return NextResponse.json({ received: true, ignored: 'unknown-order' })
    }

    const order = await getOrderById(wooOrderId)
    if (!order) {
      return NextResponse.json({ received: true, ignored: 'unknown-order' })
    }

    const statusLabel = String(payload.shipment_status || payload.current_status || '').trim()
    const metaData = [
      { key: 'tracking_number', value: awb },
      { key: 'delivery_status', value: statusLabel },
      ...(payload.etd ? [{ key: 'delivery_eta', value: String(payload.etd) }] : []),
    ]

    // 7 = delivered, 8 = cancelled, 10 = RTO delivered (per Shiprocket docs)
    if (statusId === 7) {
      await updateOrder(wooOrderId, { status: 'completed', meta_data: metaData })
    } else if (statusId === 8 || statusId === 10) {
      await updateOrder(wooOrderId, { status: 'cancelled', meta_data: metaData })
    } else {
      await updateOrder(wooOrderId, { meta_data: metaData })
    }

    return NextResponse.json({ received: true })
  } catch (error) {
    console.error('Shiprocket webhook error:', error)
    return NextResponse.json({ error: 'Webhook processing failed' }, { status: 500 })
  }
}
