export interface AudioInputRequest {
  deviceId?: string;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
}

export interface AcquiredAudioInput {
  stream: MediaStream;
  activeLabel: string;
  activeDeviceId: string;
  fellBackToDefault: boolean;
  /** False when a specific deviceId was requested, no error was thrown, yet the OS/browser opened a different deviceId. */
  deviceMismatch: boolean;
}

type GetUserMediaFn = (constraints: MediaStreamConstraints) => Promise<MediaStream>;

function isMissingDeviceError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name || '';
  return (
    name === 'OverconstrainedError' ||
    name === 'ConstraintNotSatisfiedError' ||
    name === 'NotFoundError'
  );
}

/**
 * Acquires a microphone MediaStream using `{ deviceId: { exact } }` when a
 * specific microphone is chosen so browsers cannot silently ignore the choice.
 * If that device was unplugged or its ID went stale (`OverconstrainedError` /
 * `NotFoundError`), automatically falls back to the system default microphone
 * and reports `fellBackToDefault: true` so the UI can inform the user.
 */
export async function acquireAudioInputStream(
  request: AudioInputRequest,
  getUserMediaFn?: GetUserMediaFn
): Promise<AcquiredAudioInput> {
  const gum: GetUserMediaFn | null =
    getUserMediaFn ??
    (typeof navigator !== 'undefined' &&
    navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === 'function'
      ? (c) => navigator.mediaDevices.getUserMedia(c)
      : null);

  if (!gum) {
    throw new Error('Microphone access is not supported in this browser.');
  }

  const baseConstraints: MediaTrackConstraints = {
    echoCancellation: request.echoCancellation,
    noiseSuppression: request.noiseSuppression,
    autoGainControl: request.autoGainControl,
  };

  const requestedId = (request.deviceId || '').trim();
  let stream: MediaStream;
  let fellBackToDefault = false;

  if (requestedId) {
    try {
      stream = await gum({
        audio: {
          ...baseConstraints,
          deviceId: { exact: requestedId },
        },
      });
    } catch (err) {
      if (!isMissingDeviceError(err)) {
        throw err;
      }
      stream = await gum({ audio: baseConstraints });
      fellBackToDefault = true;
    }
  } else {
    stream = await gum({ audio: baseConstraints });
  }

  const track = stream.getAudioTracks()[0] ?? null;
  const settings =
    track && typeof track.getSettings === 'function'
      ? track.getSettings()
      : undefined;
  const activeDeviceId = settings?.deviceId || '';
  const activeLabel = track?.label || '';
  const deviceMismatch = Boolean(
    requestedId &&
      !fellBackToDefault &&
      activeDeviceId &&
      activeDeviceId !== requestedId
  );

  return {
    stream,
    activeLabel,
    activeDeviceId,
    fellBackToDefault,
    deviceMismatch,
  };
}
