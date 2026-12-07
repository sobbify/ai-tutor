import { t } from '@/i18n';
import { cn } from '@/lib/cn';
import { MicOffIcon } from './Icons';

/**
 * No sound at all is reaching the browser (the recording is pure silence). On Windows this is usually the
 * microphone privacy setting, the wrong input device, or a mute key, so say exactly where to look.
 */
export function MicHelp({ live = false, className }: { live?: boolean; className?: string }) {
  return (
    <section role="alert" aria-label={t.micHelp.title} className={cn('rounded-[16px] bg-peach px-[14px] pt-[11px] pb-[12px] text-left text-peach-ink', className)}>
      <h2 className="flex items-center gap-[7px] text-[15.5px] leading-[21px] font-extrabold">
        <MicOffIcon size={18} strokeWidth={2.4} />
        {t.micHelp.title}
      </h2>
      <p className="mt-[3px] text-[14px] leading-5 font-semibold">{live ? t.micHelp.liveBody : t.micHelp.body}</p>
      <ul className="mt-[5px] flex list-disc flex-col gap-[3px] pl-[18px] text-[13.5px] leading-[19px]">
        {t.micHelp.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ul>
      {!live && <p className="mt-[6px] text-[13.5px] leading-[19px] font-bold">{t.micHelp.thenRetry}</p>}
    </section>
  );
}
