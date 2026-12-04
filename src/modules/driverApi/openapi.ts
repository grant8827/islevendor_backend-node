// The IsleDash driver app's API contract (OpenAPI 3.0), served at
// GET /api/driver/openapi.json. Kept next to driverApi.routes.ts: change one,
// change the other (test/driver.api.test.ts checks every path here exists).

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object) => ({ content: { 'application/json': { schema } } });
const err = (description: string) => ({ description, ...json(ref('Error')) });

/** The errors every authenticated endpoint can return, plus any listed. */
function responses(ok: Record<string, object>, extra: Record<number, string> = {}) {
  return {
    ...ok,
    400: err('The request body is invalid (fieldErrors says which fields).'),
    401: err('Not signed in, or the session has ended.'),
    403: err('Not a driver, not approved for deliveries, suspended, or not allowed this action.'),
    ...Object.fromEntries(Object.entries(extra).map(([code, d]) => [code, err(d)])),
  };
}

const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' }, description: 'The order (delivery) id.' };

function op(summary: string, description: string, opts: { body?: string; ok?: Record<string, object>; errors?: Record<number, string>; params?: object[] } = {}) {
  return {
    summary,
    description,
    security: [{ bearer: [] }],
    ...(opts.params && { parameters: opts.params }),
    ...(opts.body && { requestBody: { required: true, ...json(ref(opts.body)) } }),
    responses: responses(opts.ok ?? { 200: { description: 'OK' } }, opts.errors),
  };
}

const NOT_FOUND = { 404: 'No such delivery, or it isn’t yours (never 403, so ids can’t be probed).' };
const CONFLICT = { 409: 'Not possible in the delivery’s current state; the message says why.' };

export const driverApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'IsleDash driver API',
    version: '2026-12-02',
    description: [
      'The API the IsleDash driver app uses. Every endpoint needs a driver’s bearer token from POST /api/auth/login.',
      'Live events (job offers, assignments) come over socket.io on the same host, authenticated with the same token.',
      'Proof of delivery is the customer’s 6-digit code plus one signature for all the packages — no photo.',
      'Errors are JSON `{ "error": string, "fieldErrors"?: { [field]: string[] } }`.',
      'Money amounts are JMD strings with two decimals.',
    ].join('\n\n'),
  },
  servers: [{ url: '/api/driver' }],
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: {
        type: 'object',
        required: ['error'],
        properties: { error: { type: 'string' }, fieldErrors: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } } },
      },
      Package: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          sequence: { type: 'integer' },
          trackingNumber: { type: 'string', example: 'ISD-00001258-02' },
          status: {
            type: 'string',
            enum: ['PREPARING', 'LABEL_GENERATED', 'READY_FOR_PICKUP', 'PICKUP_SCAN_VERIFIED', 'PICKED_UP', 'DELIVERY_SCAN_VERIFIED', 'DELIVERED', 'DELIVERY_FAILED', 'RETURNED', 'CANCELLED', 'EXCEPTION'],
          },
          weightLb: { type: 'number' },
          lengthIn: { type: 'number', nullable: true },
          widthIn: { type: 'number', nullable: true },
          heightIn: { type: 'number', nullable: true },
          isFragile: { type: 'boolean' },
          isPerishable: { type: 'boolean' },
          needsRefrigeration: { type: 'boolean' },
          handlingNote: { type: 'string', nullable: true },
        },
      },
      PickupPoint: {
        type: 'object',
        nullable: true,
        properties: {
          name: { type: 'string' },
          address: { type: 'string' },
          parish: { type: 'string', nullable: true },
          latitude: { type: 'number', nullable: true },
          longitude: { type: 'number', nullable: true },
          contactName: { type: 'string', nullable: true },
          phoneNumber: { type: 'string', nullable: true },
          instructions: { type: 'string', nullable: true },
          openingHours: { type: 'string', nullable: true },
        },
      },
      Delivery: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['READY_FOR_PICKUP', 'PICKED_UP', 'DELIVERED', 'DELIVERY_FAILED', 'RETURNED', 'REFUNDED', 'CANCELLED'] },
          shipmentNumber: { type: 'string', nullable: true, example: 'ISD-00001258' },
          isReturnTrip: { type: 'boolean', description: 'A paid return: collect from the customer (with their return code), take to the business.' },
          isExpress: { type: 'boolean' },
          driverFeeJmd: { type: 'string' },
          deliveryAddress: { type: 'string' },
          deliveryLocation: { type: 'object', nullable: true, properties: { latitude: { type: 'number' }, longitude: { type: 'number' } } },
          customer: { type: 'object', properties: { fullName: { type: 'string' }, phoneNumber: { type: 'string' } } },
          pickup: ref('PickupPoint'),
          pickupWindow: { type: 'object', nullable: true, properties: { start: { type: 'string', format: 'date-time' }, end: { type: 'string', format: 'date-time' } } },
          packages: { type: 'array', items: ref('Package') },
          deliveryCode: { type: 'object', properties: { required: { type: 'boolean' }, verified: { type: 'boolean' }, locked: { type: 'boolean' } } },
          deliveryAttempts: { type: 'integer' },
        },
      },
      ScanRequest: {
        type: 'object',
        required: ['code'],
        properties: {
          code: { type: 'string', description: 'The code from the package label’s QR (the last part of https://…/isledash/p/<code>).' },
          clientEventId: { type: 'string', minLength: 8, maxLength: 100, description: 'The app’s own id for this scan: a retry with the same id counts once.' },
          latitude: { type: 'number' },
          longitude: { type: 'number' },
          scannedAt: { type: 'string', format: 'date-time' },
        },
      },
      ScanResponse: {
        type: 'object',
        properties: {
          result: { type: 'string', enum: ['ACCEPTED', 'DUPLICATE'] },
          scanType: { type: 'string', enum: ['PICKUP', 'DELIVERY'], description: 'Decided by the server from where the package is.' },
          replayed: { type: 'boolean', description: 'This clientEventId was seen before; this is the first answer.' },
          package: { type: 'object', properties: { id: { type: 'string' }, trackingNumber: { type: 'string' }, sequence: { type: 'integer' } } },
          shipmentNumber: { type: 'string' },
          progress: { type: 'object', properties: { total: { type: 'integer' }, scanned: { type: 'integer' } } },
          order: { type: 'object', description: 'The delivery, as GET /deliveries/{id} (without packages).' },
        },
      },
      Stage: { type: 'object', required: ['stage'], properties: { stage: { type: 'string', enum: ['EN_ROUTE_TO_PICKUP', 'ARRIVED_AT_PICKUP', 'OUT_FOR_DELIVERY', 'ARRIVING', 'ARRIVED_AT_CUSTOMER'] } } },
      Code: { type: 'object', required: ['code'], properties: { code: { type: 'string', pattern: '^\\d{6}$' } } },
      Complete: {
        type: 'object',
        required: ['receivedByCustomer', 'signature', 'signaturePoints', 'statementVersion', 'confirmed'],
        properties: {
          receivedByCustomer: { type: 'boolean', description: 'False: someone else took it with the customer’s code; give recipientName.' },
          recipientName: { type: 'string', minLength: 2, maxLength: 120 },
          signature: { type: 'string', description: 'data:image/png;base64,… — at most 250 KB. The same image can’t sign two deliveries.' },
          signaturePoints: { type: 'integer', minimum: 10, description: 'Points drawn on the pad; an untouched pad is refused.' },
          statementVersion: { type: 'string', enum: ['2026-12-02'], description: 'Shown as “I received N packages for shipment X from IsleDash.”' },
          confirmed: { type: 'boolean', enum: [true] },
          latitude: { type: 'number' },
          longitude: { type: 'number' },
        },
      },
      Failed: {
        type: 'object',
        required: ['reason'],
        properties: { reason: { type: 'string', enum: ['CUSTOMER_UNAVAILABLE', 'WRONG_ADDRESS', 'REFUSED', 'UNSAFE_LOCATION', 'DAMAGED', 'OTHER'] }, note: { type: 'string', maxLength: 500, description: 'Required for OTHER.' } },
      },
      PackageException: {
        type: 'object',
        required: ['reason'],
        properties: { reason: { type: 'string', enum: ['MISSING', 'DAMAGED', 'WRONG_LABEL', 'REFUSED', 'WRONG_WEIGHT', 'WRONG_SIZE', 'OTHER'] }, note: { type: 'string', maxLength: 500 } },
      },
      Location: { type: 'object', required: ['latitude', 'longitude'], properties: { latitude: { type: 'number' }, longitude: { type: 'number' } } },
      SyncRequest: {
        type: 'object',
        required: ['events'],
        properties: {
          events: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            items: {
              type: 'object',
              required: ['clientEventId', 'type', 'occurredAt'],
              properties: {
                clientEventId: { type: 'string', minLength: 8, maxLength: 100 },
                type: { type: 'string', enum: ['SCAN', 'LOCATION', 'NOTE', 'PROGRESS'], description: 'Anything that completes a delivery or moves money is rejected: do it online.' },
                occurredAt: { type: 'string', format: 'date-time', description: 'No more than 5 minutes ahead, or 7 days old.' },
                orderId: { type: 'string', format: 'uuid', description: 'For NOTE and PROGRESS.' },
                payload: {
                  type: 'object',
                  description: 'SCAN: { code, latitude?, longitude? }. LOCATION: { latitude, longitude }. NOTE: { note }. PROGRESS: { stage }.',
                },
              },
            },
          },
        },
      },
      SyncResponse: {
        type: 'object',
        properties: {
          results: {
            type: 'array',
            description: 'One per event, in the order sent. Events are applied oldest first.',
            items: {
              type: 'object',
              properties: {
                clientEventId: { type: 'string' },
                status: { type: 'string', enum: ['APPLIED', 'DUPLICATE', 'REJECTED'] },
                error: { type: 'string' },
                data: { type: 'object' },
              },
            },
          },
        },
      },
    },
  },
  paths: {
    '/deliveries/available': { get: op('Jobs open to this driver', 'Ready jobs from the businesses that accepted this driver, with whether their vehicle can take each (canTake, cantTakeReason).') },
    '/deliveries/assigned': { get: op('This driver’s deliveries', '{ inProgress, delivered }: jobs to collect, out for delivery, failed (to take back), and recent deliveries.') },
    '/deliveries/{id}': { get: op('One delivery', 'Everything the driver needs: customer, pickup point and window, packages, the code state.', { params: [idParam], ok: { 200: { description: 'The delivery', ...json(ref('Delivery')) } }, errors: NOT_FOUND }) },
    '/deliveries/{id}/accept': { post: op('Take a job', 'First driver wins; the vehicle must fit.', { params: [idParam], errors: { ...NOT_FOUND, ...CONFLICT } }) },
    '/deliveries/{id}/decline': { post: op('Give a job back', 'Before anything is collected. 204 if it was never this driver’s.', { params: [idParam], ok: { 200: { description: 'Given back' }, 204: { description: 'Nothing to give back' } }, errors: { ...NOT_FOUND, ...CONFLICT } }) },
    '/deliveries/{id}/progress': { post: op('Report progress', 'On the timeline and live to the business and customer.', { params: [idParam], body: 'Stage', ok: { 201: { description: 'Recorded' } }, errors: { ...NOT_FOUND, ...CONFLICT } }) },
    '/deliveries/{id}/pickup/arrive': { post: op('Arrived at the pickup', 'Same as progress ARRIVED_AT_PICKUP.', { params: [idParam], ok: { 201: { description: 'Recorded' } }, errors: { ...NOT_FOUND, ...CONFLICT } }) },
    '/deliveries/{id}/pickup/scan': {
      post: op('Scan a package at pickup', 'Scan each package’s label. The first scan of an unassigned job claims it. Unknown, replaced and cancelled labels are 403.', {
        params: [idParam],
        body: 'ScanRequest',
        ok: { 200: { description: 'Scanned', ...json(ref('ScanResponse')) } },
        errors: { 409: 'Held package, wrong state, another driver’s job, or the vehicle can’t take it.' },
      }),
    },
    '/deliveries/{id}/pickup/confirm': { post: op('Confirm pickup', 'Once every package is scanned. The customer is then given their delivery code.', { params: [idParam], errors: { ...NOT_FOUND, 409: 'Packages still to scan (listed), or held.' } }) },
    '/deliveries/{id}/delivery/arrive': { post: op('Arrived at the customer', 'Same as progress ARRIVED_AT_CUSTOMER.', { params: [idParam], ok: { 201: { description: 'Recorded' } }, errors: { ...NOT_FOUND, ...CONFLICT } }) },
    '/deliveries/{id}/delivery/scan': {
      post: op('Scan a package at the door', 'Same endpoint behaviour as pickup scan; the server knows it’s a delivery scan. A driver who started at another customer’s door gets 409 until that one is finished.', {
        params: [idParam],
        body: 'ScanRequest',
        ok: { 200: { description: 'Scanned', ...json(ref('ScanResponse')) } },
        errors: CONFLICT,
      }),
    },
    '/deliveries/{id}/recipient/verify': { post: op('Check the customer’s code', 'After every package is scanned at the door. 400 says how many tries are left; 423 once locked (5 wrong tries).', { params: [idParam], body: 'Code', ok: { 200: { description: '{ verified: true }' } }, errors: { ...NOT_FOUND, ...CONFLICT, 423: 'Locked — IsleVendor must send the customer a new code.' } }) },
    '/deliveries/{id}/complete': { post: op('Complete the delivery', 'With the recipient’s signature, once the code is checked. Marks every package delivered, records the proof (POD-…) and pays the driver.', { params: [idParam], body: 'Complete', ok: { 200: { description: '{ delivered: true, receiptNumber }' } }, errors: { ...NOT_FOUND, ...CONFLICT } }) },
    '/deliveries/{id}/proof/signature': { post: op('Complete the delivery (alias)', 'The signature is given with the completion; same as /complete.', { params: [idParam], body: 'Complete', errors: { ...NOT_FOUND, ...CONFLICT } }) },
    '/deliveries/{id}/proof/photo': { post: op('Not used', 'Always 410: proof is the code and the signature.', { params: [idParam], ok: { 410: err('Gone') } }) },
    '/deliveries/{id}/failed': { post: op('Report a failed delivery', 'The driver can try again (/retry) or take it back to the business, which settles the driver’s pay.', { params: [idParam], body: 'Failed', errors: { ...NOT_FOUND, ...CONFLICT } }) },
    '/deliveries/{id}/retry': { post: op('Try again', 'After a failed attempt; every package is scanned at the door again.', { params: [idParam], errors: { ...NOT_FOUND, ...CONFLICT } }) },
    '/deliveries/{id}/return/collect': { post: op('Collect a paid return', 'With the customer’s return code. Collecting claims an open return job.', { params: [idParam], body: 'Code', errors: { ...NOT_FOUND, ...CONFLICT, 423: 'Locked.' } }) },
    '/deliveries/{id}/return/collect-failed': { post: op('Couldn’t collect a return', 'Goes to IsleVendor to decide the driver’s pay.', { params: [idParam], body: 'Failed', errors: { ...NOT_FOUND, ...CONFLICT } }) },
    '/packages/{id}/exception': {
      post: op('Report a package problem at pickup', 'Missing, damaged, wrong label… holds the pickup until the business sorts it or IsleVendor takes it out.', {
        params: [{ ...idParam, description: 'The package id.' }],
        body: 'PackageException',
        errors: { ...NOT_FOUND, ...CONFLICT },
      }),
    },
    '/deliveries/{id}/location': { post: op('Share position', 'Same as /location.', { params: [idParam], body: 'Location', ok: { 204: { description: 'Saved' } }, errors: CONFLICT }) },
    '/location': { post: op('Share position', 'Only while online or on a delivery. Socket “driver:heartbeat” does the same.', { body: 'Location', ok: { 204: { description: 'Saved' } }, errors: { 409: 'Not online and no delivery.' } }) },
    '/deliveries/sync': { post: op('Send queued offline events', 'Scans, positions, notes and progress recorded offline. Each event is applied once; each gets its own result.', { body: 'SyncRequest', ok: { 200: { description: 'Results', ...json(ref('SyncResponse')) } } }) },
    '/earnings': { get: op('Balances', 'Pending (held until delivery) and available-to-withdraw, in JMD.') },
    '/transactions': { get: op('Earnings history', 'One entry per delivery paid, reversed ones marked.') },
    '/withdrawals': { get: op('Withdrawals', 'Past and pending payout requests.'), post: op('Withdraw', 'Everything available, as a payout request IsleVendor pays.', { errors: { 409: 'Nothing available.', 503: 'Withdrawals are switched off.' } }) },
    '/summary': { get: op('Home figures', 'Earned today, this week and this month (Jamaica time), deliveries done, balances, active deliveries, suspension.') },
    '/history': { get: op('Delivery history', 'Finished work, newest first, 30 a page. ?status=all|delivered|failed&from=YYYY-MM-DD&to=YYYY-MM-DD&page=1') },
    '/history/{id}/receipt': { get: op('Delivery receipt', 'The proof of one finished delivery: receipt number, who received it, packages, pay. Not the signature image.', { errors: { 404: 'Not this driver’s delivery.' } }) },
    '/notifications': { get: op('Notifications', 'What changed in the last 30 days: pay, withdrawals, failed-delivery decisions, documents, suspension. Read state is kept on the phone.') },
    '/vehicle': { get: op('Vehicle', 'The vehicle, its limits and the vehicle types.'), put: op('Update vehicle', 'Type, make, model, year, plate, cold box and the driver’s own limits.', { errors: { 400: 'Invalid vehicle.' } }) },
    '/document-alerts': { get: op('Document alerts', 'Documents expired or expiring within 7 days.') },
    '/openapi.json': { get: { summary: 'This document', responses: { 200: { description: 'OpenAPI 3.0' } } } },
  },
} as const;
