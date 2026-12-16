import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/auth'
import { getOrderById } from '@/lib/woocommerce'
import { shiprocketEnabled, trackShipmentByAwb, SHIPROCKET_WEBHOOK_STATUSES } from '@/lib/shiprocket'

export async function GET(request: NextRequest) {
  try {
    const session = await auth()
    const sessionEmail = session?.user?.email?.trim().toLowerCase()
    if (!sessionEmail) {
      return NextResponse.json({ error: 'Please sign in to track your order' }, { status: 401 })
    }

    const { searchParams } = new URL(request.url)
    const id = Number(searchParams.get('id'))

    if (!id) {
      return NextResponse.json({ error: 'Order ID is required' }, { status: 400 })
    }

    const order = await getOrderById(id)
    if (!order || order.billing?.email?.toLowerCase() !== sessionEmail) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 })
    }

    const meta = Object.fromEntries((order.meta_data || []).map((m) => [m.key, m.value]))
    const shippingLines = (order as any).shipping_lines || []
    const fulfilment =
      meta._elite_fulfilment ||
      (shippingLines.some((line: any) => String(line?.method_id || '').includes('local_pickup')) ? 'pickup' : 'delivery')

    const awb = String(meta.tracking_number || '')
    let live: { status: string; eta?: string; scans: { date: string; status: string; location: string }[] } | null = null
    if (awb && shiprocketEnabled()) {
      live = await trackShipmentByAwb(awb).catch(() => null)
    }

    return NextResponse.json({
      id: order.id,
      status: String(order.status || ''),
      total: String(order.total || '0'),
      date_created: order.date_created,
      line_items: order.line_items,
      tracking_number: awb,
      courier: String(meta.courier || ''),
      delivery_status: (() => {
        const raw = String(live?.status || meta.delivery_status || '')
        return /^\d+$/.test(raw) ? SHIPROCKET_WEBHOOK_STATUSES[Number(raw)] || raw : raw
      })(),
      delivery_eta: live?.eta || String(meta._elite_delivery_estimate || meta.delivery_eta || ''),
      tracking_scans: live?.scans || [],
      fulfilment,
      shipping: order.shipping,
    })
  } catch (error: any) {
    return NextResponse.json({ error: error.message || 'Failed to track order' }, { status: 500 })
  }
}
