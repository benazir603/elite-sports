export type ShippingZone = 'local' | 'tamilnadu' | 'south' | 'north'

export const ZONE_LABELS: Record<ShippingZone, string> = {
  local: 'Local (Chennai)',
  tamilnadu: 'Tamil Nadu',
  south: 'South India',
  north: 'North India',
}

const DEFAULT_ITEM_WEIGHT_KG = 1
const SOUTH_STATES = ['kerala', 'andhra pradesh', 'karnataka', 'telangana', 'puducherry', 'pondicherry']

export function getShippingZone(state: string, postcode: string): ShippingZone {
  if (/^600\d{3}$/.test(postcode.trim())) return 'local'
  const s = state.trim().toLowerCase()
  if (s === 'tamil nadu' || s === 'tamilnadu' || s === 'tn') return 'tamilnadu'
  if (SOUTH_STATES.includes(s)) return 'south'
  return 'north'
}

export const COURIER_CHARGE = 60
export const PACKAGING_CHARGE = 50
export const FLAT_SHIPPING_TOTAL = COURIER_CHARGE + PACKAGING_CHARGE

/** Flat delivery charge: courier ₹60 + packaging ₹50 = ₹110. */
export function calculateShipping(): { courier: number; packaging: number; total: number } {
  return { courier: COURIER_CHARGE, packaging: PACKAGING_CHARGE, total: FLAT_SHIPPING_TOTAL }
}

export interface DeliveryCharge {
  courier: number
  packaging: number
  total: number
  courierName?: string
  etaDays?: string
  live: boolean
}

/**
 * Live courier rate from Shiprocket (cheapest courier for the PIN + weight)
 * plus packaging. Falls back to the flat rate when Shiprocket isn't
 * configured, errors, or reports the PIN unserviceable.
 */
export async function getDeliveryCharge(postcode: string, weightKg: number, cod = false): Promise<DeliveryCharge> {
  try {
    const { shiprocketEnabled, getFreightQuote } = await import('@/lib/shiprocket')
    if (shiprocketEnabled()) {
      const quote = await getFreightQuote(postcode.trim(), Math.max(weightKg, 0.1), cod)
      if (quote) {
        const courier = Math.round(quote.freight)
        return { courier, packaging: PACKAGING_CHARGE, total: courier + PACKAGING_CHARGE, courierName: quote.courierName, etaDays: quote.etaDays, live: true }
      }
    }
  } catch (error) {
    console.error('Shiprocket freight quote failed, using flat rate:', error)
  }
  return { ...calculateShipping(), live: false }
}

export function itemWeightKg(productWeight: string | number | null | undefined): number {
  const weight = Number(productWeight)
  return Number.isFinite(weight) && weight > 0 ? weight : DEFAULT_ITEM_WEIGHT_KG
}

export interface ProductDimensions {
  length?: string | number | null
  width?: string | number | null
  height?: string | number | null
}

export interface ParcelSpec {
  length: number
  breadth: number
  height: number
  weightKg: number
  volumetricKg: number
  billedKg: number
}

export const VOLUMETRIC_DIVISOR = 5000

function cm(value: string | number | null | undefined): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * Computes the parcel for a set of items: longest length, widest breadth,
 * stacked heights. Items without Woo dimensions use the env defaults
 * (70x10x10 = 1.4 kg volumetric). billedKg is what the courier will
 * charge for: max(actual weight, volumetric weight).
 */
export function computeParcel(
  items: { quantity: number; weightKg: number; dimensions?: ProductDimensions | null }[]
): ParcelSpec {
  const fallbackL = Number(process.env.SHIPROCKET_PARCEL_LENGTH) || 75
  const fallbackB = Number(process.env.SHIPROCKET_PARCEL_BREADTH) || 27.5
  const fallbackH = Number(process.env.SHIPROCKET_PARCEL_HEIGHT) || 5

  let length = 0
  let breadth = 0
  let height = 0
  let weightKg = 0

  for (const item of items) {
    const l = cm(item.dimensions?.length) || fallbackL
    const b = cm(item.dimensions?.width) || fallbackB
    const h = cm(item.dimensions?.height) || fallbackH
    length = Math.max(length, l)
    breadth = Math.max(breadth, b)
    height += h * item.quantity
    weightKg += item.weightKg * item.quantity
  }

  const volumetricKg = (length * breadth * height) / VOLUMETRIC_DIVISOR
  return {
    length,
    breadth,
    height,
    weightKg,
    volumetricKg: Number(volumetricKg.toFixed(3)),
    billedKg: Number(Math.max(weightKg, volumetricKg, 0.1).toFixed(3)),
  }
}
