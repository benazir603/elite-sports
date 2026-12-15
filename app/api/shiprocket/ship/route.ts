import { NextRequest, NextResponse } from 'next/server'
import { requireMaintenanceAuth } from '@/lib/maintenance-auth'
import { createShipmentForOrder } from '@/lib/shiprocket'

// Manual retry for orders whose Shiprocket booking failed or predates the
// integration. Call with: Authorization: Bearer <MAINTENANCE_API_KEY>
export async function POST(request: NextRequest) {
  const authError = requireMaintenanceAuth(request)
  if (authError) return authError

  try {
    const body = await request.json().catch(() => ({}))
    const orderId = Number(body.orderId ?? new URL(request.url).searchParams.get('orderId'))
    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
      return NextResponse.json({ error: 'orderId is required' }, { status: 400 })
    }

    const result = await createShipmentForOrder(orderId)
    return NextResponse.json(result)
  } catch (error) {
    console.error('Shiprocket retry error:', error)
    const message = error instanceof Error ? error.message : 'Shipment failed'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
