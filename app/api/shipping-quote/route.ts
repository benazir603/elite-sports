import { NextRequest, NextResponse } from 'next/server'
import { getProductById } from '@/lib/woocommerce'
import { computeParcel, getDeliveryCharge, getShippingZone, itemWeightKg, ZONE_LABELS } from '@/lib/shipping'

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const cart = Array.isArray(body.cart) ? body.cart : []
    const state = typeof body.state === 'string' ? body.state : ''
    const postcode = typeof body.postcode === 'string' ? body.postcode : ''
    const cod = body.paymentMethod === 'cod'

    if (cart.length === 0 || cart.length > 50) {
      return NextResponse.json({ error: 'Your cart is invalid' }, { status: 400 })
    }
    if (!state.trim() || !/^\d{6}$/.test(postcode.trim())) {
      return NextResponse.json({ error: 'Enter your state and 6-digit PIN code' }, { status: 400 })
    }

    const parcelItems = []
    for (const item of cart) {
      const productId = Number(item?.id)
      const quantity = Number(item?.qty)
      if (!Number.isSafeInteger(productId) || productId <= 0 || !Number.isSafeInteger(quantity) || quantity <= 0) {
        return NextResponse.json({ error: 'Your cart is invalid' }, { status: 400 })
      }
      const product = await getProductById(productId, true)
      parcelItems.push({ quantity, weightKg: itemWeightKg(product?.weight), dimensions: product?.dimensions })
    }

    const zone = getShippingZone(state, postcode)
    const parcel = computeParcel(parcelItems)
    const charge = await getDeliveryCharge(postcode, parcel.billedKg, cod)
    return NextResponse.json({
      zone,
      zoneLabel: ZONE_LABELS[zone],
      weightKg: parcel.billedKg,
      courier: charge.courier,
      packaging: charge.packaging,
      charge: charge.total,
      courierName: charge.courierName,
      etaDays: charge.etaDays,
      liveRate: charge.live,
    })
  } catch (error) {
    console.error('Shipping quote error:', error)
    return NextResponse.json({ error: 'Could not calculate shipping' }, { status: 500 })
  }
}
