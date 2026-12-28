// A recovery scan that runs on a timer only while there is unfinished work.
//
// The recovery scans (studentMarkingRecovery.js, markSchemeConsumer.js and
// the worker's postOcrMarking.js) used to query SQL every 15 or 60 seconds
// for ever, so Azure SQL serverless, which pauses after 15 minutes with no
// activity, never paused. Now each scan reports whether unfinished work
// remains: while it does, the next scan runs intervalMs later; when it
// doesn't, scanning stops until wake() is called (when new work is queued, a
// queue message arrives, or the process starts). An idle app sends SQL
// nothing.
//
// A scan that fails counts as "work may remain", so recovery never stops on
// an error. wake() during a scan makes another scan run straight after it,
// so work queued while a scan was finishing is never missed.
//
// The same as backend/src/services/workScanner.js (the worker is its own
// package). Used by postOcrMarking.js.
export function makeWorkScanner({ scan, intervalMs, onError = () => {}, timers = globalThis }) {
    let scheduled = false
    let scanning = false
    let wokenDuringScan = false

    function schedule(delay) {
        if (scheduled || scanning) return
        scheduled = true
        timers.setTimeout(run, delay)?.unref?.()
    }

    async function run() {
        scheduled = false
        scanning = true
        wokenDuringScan = false
        let more = true
        try {
            more = await scan()
        } catch (err) {
            onError(err)
        } finally {
            scanning = false
        }
        if (more) schedule(intervalMs)
        else if (wokenDuringScan) schedule(0)
    }

    return {
        wake() {
            if (scanning) wokenDuringScan = true
            else schedule(0)
        },
    }
}
