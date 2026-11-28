const mongoose = require('mongoose');

/**
 * A WhatsApp send planned for a set time (for example the event-morning reminder). It lives in the database, so it survives
 * restarts and deploys, and whichever server instance is running claims it at run time.
 */
const scheduledSendSchema = new mongoose.Schema(
  {
    _id: String, // a name that says what it is, e.g. "reminder-2026-11-29"
    kind: { type: String, enum: ['reminder'], default: 'reminder' },
    event: { type: mongoose.Schema.Types.ObjectId, ref: 'Event', required: true },
    runAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true }, // never send later than this: a reminder that arrives after the event is worse than none
    timeText: { type: String, required: true }, // the "report by" time shown in the message
    status: { type: String, enum: ['pending', 'running', 'done'], default: 'pending', index: true },
    attempts: { type: Number, default: 0 },
    heartbeatAt: Date,
    startedAt: Date,
    finishedAt: Date,
    sent: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    note: String,
  },
  { timestamps: true, versionKey: false }
);

module.exports = mongoose.models.ScheduledSend || mongoose.model('ScheduledSend', scheduledSendSchema);
