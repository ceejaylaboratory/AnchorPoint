type UploadStatus = 'uploading' | 'complete' | 'error';

type UploadProgressBarProps = {
  progress: number;
  label?: string;
  status?: UploadStatus;
  indeterminate?: boolean;
  errorMessage?: string;
};

const statusText: Record<UploadStatus, string> = {
  uploading: 'Uploading',
  complete: 'Complete',
  error: 'Failed',
};

export const UploadProgressBar = ({
  progress,
  label,
  status = 'uploading',
  indeterminate = false,
  errorMessage,
}: UploadProgressBarProps) => {
  const clamped = Math.min(100, Math.max(0, progress));
  const isError = status === 'error';
  const isComplete = status === 'complete';
  const isIndeterminate = indeterminate && status === 'uploading';

  const barColor = isError
    ? 'bg-red-500'
    : isComplete
      ? 'bg-emerald-500'
      : 'bg-gradient-to-r from-primary to-accent';

  const ariaValueNow = isIndeterminate ? undefined : clamped;

  return (
    <div className="w-full space-y-1">
      {(label || status) && (
        <div className="flex items-center justify-between text-xs text-slate-400">
          <span className="flex items-center gap-1.5">
            {label && <span>{label}</span>}
            <span
              className={
                isError
                  ? 'text-red-400'
                  : isComplete
                    ? 'text-emerald-400'
                    : 'text-slate-400'
              }
            >
              {statusText[status]}
            </span>
          </span>
          {!isIndeterminate && <span>{clamped}%</span>}
        </div>
      )}
      <div
        className="h-2 w-full overflow-hidden rounded-full bg-slate-800"
        role="progressbar"
        aria-valuenow={ariaValueNow}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={
          isIndeterminate
            ? `${statusText[status]}`
            : `${statusText[status]} ${clamped}%`
        }
        aria-label={label ?? 'Upload progress'}
        aria-busy={status === 'uploading'}
      >
        {isIndeterminate ? (
          <div
            className={`h-full w-1/3 animate-pulse rounded-full ${barColor}`}
          />
        ) : (
          <div
            className={`h-full ${barColor} transition-all duration-300`}
            style={{ width: `${clamped}%` }}
          />
        )}
      </div>
      {isError && errorMessage && (
        <p className="text-xs text-red-400" role="alert">
          {errorMessage}
        </p>
      )}
    </div>
  );
};

export default UploadProgressBar;