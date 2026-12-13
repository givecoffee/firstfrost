// Import this first in browser entry points, before anything that builds a zod schema.
//
// zod probes for eval support (`new Function('')`) when it builds an object schema.
// The probe's error is caught, but under our CSP (script-src 'self', no 'unsafe-eval')
// the browser still reports it, so every page load put a CSP error in the Console.
// jitless skips the probe; zod then parses without its compiled fast path, which
// makes no measurable difference at the form sizes the web app handles.
import { config } from 'zod'

config({ jitless: true })
