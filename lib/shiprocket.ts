import { getOrderById, updateOrder, WooCommerceOrder } from '@/lib/woocommerce'

const API_BASE = 'https://apiv2.shiprocket.in/v1/external'
const EMAIL = process.env.SHIPROCKET_EMAIL
const PASSWORD = process.env.SHIPROCKET_PASSWORD
const PICKUP_LOCATION = process.env.SHIPROCKET_PICKUP_LOCATION || 'Primary'
const CHANNEL_ID = process.env.SHIPROCKET_CHANNEL_ID

// Default parcel dimensions (cm) — tuned for badminton rackets.
const PARCEL_LENGTH = Number(process.env.SHIPROCKET_PARCEL_LENGTH) || 75
const PARCEL_BREADTH = Number(process.env.SHIPROCKET_PARCEL_BREADTH) || 27.5
const PARCEL_HEIGHT = Number(process.env.SHIPROCKET_PARCEL_HEIGHT) || 5
const DEFAULT_WEIGHT_KG = 0.5

let cachedToken: { token: string; expiresAt: number } | null = null

export function shiprocketEnabled() {
  return Boolean(EMAIL && PASSWORD)
}

async function request<T>(path: string, init: RequestInit, retry = true): Promise<T> {
  const token = await getToken()
  const res = await fetch(`${API_BASE}/${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...init.headers },
    cache: 'no-store',
  })
  if (res.status === 401 && retry) {
    cachedToken = null
    return request(path, init, false)
  }
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Shiprocket ${path} failed: ${res.status} ${text}`)
  }
  return res.json() as Promise<T>
}

async function getToken(): Promise<string> {
  if (!EMAIL || !PASSWORD) {
    throw new Error('SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD must be set in .env.local')
  }
  // Shiprocket tokens live 10 days; refresh a day early.
  if (cachedToken && cachedToken.expiresAt > Date.now()) {
    return cachedToken.token
  }
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    cache: 'no-store',
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Shiprocket auth failed: ${res.status} ${text}`)
  }
  const data = (await res.json()) as { token: string }
  cachedToken = { token: data.token, expiresAt: Date.now() + 9 * 24 * 60 * 60 * 1000 }
  return data.token
}

function meta(order: WooCommerceOrder, key: string) {
  return order.meta_data?.find((item) => item.key === key)?.value
}

/**
 * Creates a Shiprocket shipment for a paid WooCommerce delivery order:
 * adhoc order -> AWB assignment -> pickup request. Stores the resulting
 * IDs and tracking details back on the Woo order as meta.
 * No-op when Shiprocket isn't configured, the order is pickup, or a
 * shipment already exists for the order.
 */
export async function createShipmentForOrder(orderId: number) {
  if (!shiprocketEnabled()) return { skipped: 'not-configured' as const }

  const order = await getOrderById(orderId)
  if (!order) throw new Error(`Order ${orderId} not found`)
  if (meta(order, '_elite_fulfilment') === 'pickup') return { skipped: 'pickup' as const }

  const existing = meta(order, '_shiprocket_shipment_id')
  if (existing && meta(order, 'tracking_number')) {
    return { skipped: 'already-shipped' as const, shipmentId: existing }
  }

  const shippingAddr = order.shipping && order.shipping.address_1 ? order.shipping : order.billing
  // Parcel dims + billed weight stored at order creation (real Woo product
  // dims). Fall back to env defaults for legacy orders without them.
  const actualWeight = Math.max(Number(meta(order, '_elite_shipping_weight_kg')) || 0, 0) || DEFAULT_WEIGHT_KG
  const parcelL = Number(meta(order, '_elite_parcel_length')) || PARCEL_LENGTH
  const parcelB = Number(meta(order, '_elite_parcel_breadth')) || PARCEL_BREADTH
  const parcelH = Number(meta(order, '_elite_parcel_height')) || PARCEL_HEIGHT
  const weight = Math.max(
    Number(meta(order, '_elite_billed_weight_kg')) || 0,
    actualWeight,
    (parcelL * parcelB * parcelH) / 5000
  )
  const isCod = meta(order, '_elite_payment_method') === 'cod'
  // Book with the cheapest courier for the lane — the same one the customer
  // was quoted at checkout.
  const courierId = shippingAddr?.postcode
    ? await getFreightQuote(shippingAddr.postcode, weight, isCod).then((q) => q?.courierId).catch(() => undefined)
    : undefined

  // Shipment exists but no AWB yet (e.g. wallet was empty) — retry just AWB + pickup.
  if (existing) {
    return assignAwbAndPickup(order.id, Number(existing), {
      shiprocketOrderId: Number(meta(order, '_shiprocket_order_id')) || undefined,
      courierId,
    })
  }

  const shipping = shippingAddr
  const email = order.billing?.email || ''
  const phone = order.billing?.phone || ''
  if (!shipping?.address_1 || !shipping.postcode || !shipping.city || !shipping.state || !email || !phone) {
    throw new Error(`Order ${orderId} is missing shipping address, email or phone`)
  }

  const nameRegex = /^[a-z0-9\s\-',.&()]*$/i
  const orderItems = order.line_items.map((item, index) => ({
    name: nameRegex.test(item.name) ? item.name : `Product ${item.product_id || index + 1}`,
    sku: item.sku || `item-${item.product_id || item.variation_id || index + 1}`,
    units: item.quantity,
    selling_price: (Number(item.total) / item.quantity).toFixed(2),
  }))

  const created = await request<{ order_id: number; shipment_id: number; status?: string }>(
    'orders/create/adhoc',
    {
      method: 'POST',
      body: JSON.stringify({
        order_id: `WC-${order.id}`,
        order_date: new Date(order.date_created).toISOString().slice(0, 19).replace('T', ' '),
        pickup_location: PICKUP_LOCATION,
        ...(CHANNEL_ID ? { channel_id: Number(CHANNEL_ID) } : {}),
        billing_customer_name: shipping.first_name || 'Customer',
        billing_last_name: shipping.last_name || '',
        billing_address: shipping.address_1,
        billing_address_2: shipping.address_2 || '',
        billing_city: shipping.city,
        billing_pincode: shipping.postcode,
        billing_state: shipping.state,
        billing_country: 'India',
        billing_email: email,
        billing_phone: phone.replace(/\D/g, '').slice(-10),
        shipping_is_billing: true,
        order_items: orderItems,
        payment_method: isCod ? 'COD' : 'Prepaid',
        sub_total: order.total,
        length: parcelL,
        breadth: parcelB,
        height: parcelH,
        weight: Number(weight.toFixed(3)),
      }),
    }
  )

  const awbResult = await assignAwbAndPickup(order.id, created.shipment_id, { courierId })

  await updateOrder(order.id, {
    meta_data: [
      { key: '_shiprocket_order_id', value: String(created.order_id) },
      { key: '_shiprocket_shipment_id', value: String(created.shipment_id) },
    ],
  })

  return { ...awbResult, shiprocketOrderId: created.order_id }
}

async function assignAwbAndPickup(
  wooOrderId: number,
  shipmentId: number,
  extra: { shiprocketOrderId?: number; courierId?: number }
) {
  const awb = await request<{
    awb_assign_status?: number
    message?: string
    response?: { data?: { awb_code?: string; courier_name?: string; awb_assign_error?: string } }
  }>(
    'courier/assign/awb',
    { method: 'POST', body: JSON.stringify({ shipment_id: shipmentId, ...(extra.courierId ? { courier_id: extra.courierId } : {}) }) }
  ).catch((error) => {
    console.error(`Shiprocket AWB assignment failed for order ${wooOrderId}:`, error)
    return null
  })

  const awbCode = awb?.response?.data?.awb_code || ''
  const courierName = awb?.response?.data?.courier_name || ''
  const awbError = awb?.response?.data?.awb_assign_error || awb?.message || null

  if (awbCode) {
    await request('courier/generate/pickup', {
      method: 'POST',
      body: JSON.stringify({ shipment_id: [shipmentId] }),
    }).catch((error) => console.error(`Shiprocket pickup request failed for order ${wooOrderId}:`, error))

    await updateOrder(wooOrderId, {
      meta_data: [
        { key: 'tracking_number', value: awbCode },
        ...(courierName ? [{ key: 'courier', value: courierName }] : []),
      ],
    })
  }

  return {
    skipped: null,
    orderId: wooOrderId,
    shiprocketOrderId: extra.shiprocketOrderId ?? null,
    shipmentId,
    awb: awbCode || null,
    courier: courierName || null,
    awbError: awbCode ? null : awbError,
  }
}

export interface ShiprocketTracking {
  status: string
  statusCode?: number
  eta?: string
  scans: { date: string; status: string; location: string }[]
}

export async function trackShipmentByAwb(awb: string): Promise<ShiprocketTracking | null> {
  const data = await request<{
    tracking_data?: {
      shipment_status?: string
      shipment_status_id?: number
      etd?: string
      shipment_track_activities?: { date?: string; activity?: string; location?: string; 'sr-status-label'?: string }[]
      track_url?: string
    }
  }>(`courier/track/awb/${encodeURIComponent(awb)}`, { method: 'GET' })

  const tracking = data.tracking_data
  if (!tracking) return null
  return {
    status: tracking.shipment_status || '',
    statusCode: tracking.shipment_status_id,
    eta: tracking.etd,
    scans: (tracking.shipment_track_activities || []).map((scan) => ({
      date: scan.date || '',
      status: scan['sr-status-label'] || scan.activity || '',
      location: scan.location || '',
    })),
  }
}

export interface FreightQuote {
  freight: number
  courierName: string
  courierId?: number
  etaDays?: string
}

/** Returns the cheapest available courier's freight for a PIN code, or null if unserviceable. */
export async function getFreightQuote(pincode: string, weightKg: number, cod = false): Promise<FreightQuote | null> {
  const params = new URLSearchParams({
    pickup_postcode: process.env.SHIPROCKET_PICKUP_PINCODE || '600001',
    delivery_postcode: pincode,
    weight: String(Math.max(weightKg, 0.1)),
    cod: cod ? '1' : '0',
  })
  const data = await request<{
    data?: { available_courier_companies?: { courier_name?: string; courier_id?: number; freight_charge?: number; estimated_delivery_days?: string }[] }
  }>(`courier/serviceability?${params.toString()}`, { method: 'GET' })

  const couriers = (data.data?.available_courier_companies || [])
    .filter((c) => typeof c.freight_charge === 'number' && c.freight_charge > 0)
    .sort((a, b) => (a.freight_charge || 0) - (b.freight_charge || 0))
  const cheapest = couriers[0]
  if (!cheapest) return null
  return {
    freight: cheapest.freight_charge || 0,
    courierName: cheapest.courier_name || '',
    courierId: cheapest.courier_id,
    etaDays: cheapest.estimated_delivery_days,
  }
}

export const SHIPROCKET_WEBHOOK_STATUSES: Record<number, string> = {
  6: 'Shipped',
  7: 'Delivered',
  8: 'Cancelled',
  9: 'RTO Initiated',
  10: 'RTO Delivered',
  11: 'Pending',
  12: 'Lost',
  13: 'Pickup Error',
  14: 'Pickup Exception',
  15: 'Pickup Scheduled',
  16: 'Pickup Scheduled',
  17: 'Out for Delivery',
  18: 'In Transit',
  19: 'Pickup Scheduled',
  20: 'Pickup Exception',
  21: 'Undelivered',
  22: 'Delayed',
  23: 'Partially Delivered',
  24: 'Destroyed',
  25: 'Damaged',
  26: 'Fulfilled',
  38: 'Reached Destination Hub',
  41: 'Out for Pickup',
  42: 'Misrouted',
  43: 'Pickup Rescheduled',
  44: 'Pickup Failed',
}
