import React from 'react';

type InfoCardTone = 'emerald' | 'amber' | 'rose' | 'slate' | 'violet';

interface InfoCardBadge {
  label: React.ReactNode;
  tone: InfoCardTone;
  icon?: React.ReactNode;
}

type InfoCardItem =
  | { title: React.ReactNode; description?: React.ReactNode }
  | { label: React.ReactNode; value: React.ReactNode; tone: InfoCardTone };

interface InfoCardProps {
  eyebrow: string;
  icon?: React.ReactNode;
  title: React.ReactNode;
  description: React.ReactNode;
  badges?: InfoCardBadge[];
  actions?: React.ReactNode;
  items?: InfoCardItem[];
  columns?: 3 | 4;
  compact?: boolean;
}

const BADGE_TONES: Record<InfoCardTone, string> = {
  emerald:
    'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 dark:bg-emerald-400/15 dark:text-emerald-300 dark:ring-emerald-400/30',
  amber:
    'bg-amber-50 text-amber-800 ring-1 ring-amber-200 dark:bg-amber-400/15 dark:text-amber-200 dark:ring-amber-300/30',
  rose: 'bg-rose-50 text-rose-700 ring-1 ring-rose-200 dark:bg-rose-400/15 dark:text-rose-200 dark:ring-rose-400/30',
  slate:
    'bg-slate-100 text-slate-700 ring-1 ring-slate-200 dark:bg-white/10 dark:text-slate-200 dark:ring-white/15',
  violet:
    'bg-violet-50 text-violet-700 ring-1 ring-violet-200 dark:bg-violet-400/15 dark:text-violet-200 dark:ring-violet-300/30',
};

const VALUE_TONES: Record<InfoCardTone, string> = {
  emerald: 'text-emerald-700 dark:text-emerald-300',
  amber: 'text-amber-700 dark:text-amber-200',
  rose: 'text-rose-700 dark:text-rose-300',
  slate: 'text-slate-700 dark:text-slate-200',
  violet: 'text-violet-700 dark:text-violet-200',
};

/**
 * Shared informational card. It carries explanation, guidance or status copy
 * on a light surface in light mode and the dark navy surface in dark mode.
 * Normal data cards, forms and warning/error alerts keep their own components.
 */
export function InfoCard({
  eyebrow,
  icon,
  title,
  description,
  badges,
  actions,
  items,
  columns = 4,
  compact = false,
}: InfoCardProps) {
  const gridClass = columns === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2 xl:grid-cols-4';

  return (
    <div
      className={`overflow-hidden rounded-2xl border border-slate-200 bg-gradient-to-br from-white via-slate-50 to-indigo-50/70 text-slate-900 shadow-sm dark:border-indigo-900/50 dark:from-slate-900 dark:via-slate-900 dark:to-indigo-950 dark:text-white dark:shadow-lg ${
        compact ? 'p-3.5' : 'p-5'
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-3xl flex-1">
          <p className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-[0.16em] text-indigo-600 dark:text-indigo-300">
            {icon}
            {eyebrow}
          </p>
          <h3
            className={`mt-1 break-words font-bold tracking-tight ${
              compact ? 'text-sm' : 'text-lg'
            }`}
          >
            {title}
          </h3>
          <div
            className={`${
              compact ? 'mt-1.5 text-[11px] leading-5' : 'mt-2 text-xs leading-6'
            } break-words text-slate-600 dark:text-slate-300`}
          >
            {description}
          </div>
        </div>
        {(badges?.length || actions != null) && (
          <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
            {badges?.map((badge, index) => (
              <span
                key={index}
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] font-bold ${
                  BADGE_TONES[badge.tone]
                }`}
              >
                {badge.icon}
                {badge.label}
              </span>
            ))}
            {actions}
          </div>
        )}
      </div>

      {items && items.length > 0 && (
        <div
          className={`mt-4 grid grid-cols-1 gap-2 text-[11px] text-slate-600 dark:text-slate-300 ${gridClass}`}
        >
          {items.map((item, index) => {
            if ('label' in item) {
              return (
                <div
                  key={index}
                  className="rounded-lg border border-slate-200 bg-white/80 px-2.5 py-2 dark:border-white/10 dark:bg-white/5"
                >
                  <span className="block text-[10px] font-bold uppercase tracking-wide text-slate-600 dark:text-slate-400">
                    {item.label}
                  </span>
                  <span
                    className={`mt-0.5 block font-mono text-xs font-extrabold ${VALUE_TONES[item.tone]}`}
                  >
                    {item.value}
                  </span>
                </div>
              );
            }

            const number = (
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-[10px] font-bold text-indigo-700 dark:bg-indigo-400/20 dark:text-indigo-200">
                {index + 1}
              </span>
            );

            if (item.description !== undefined) {
              return (
                <div
                  key={index}
                  className="rounded-xl border border-slate-200 bg-white/80 p-3 dark:border-white/10 dark:bg-white/5"
                >
                  <div className="flex items-center gap-2 font-bold text-slate-900 dark:text-white">
                    {number}
                    <span>{item.title}</span>
                  </div>
                  <p className="mt-1 text-[11px] leading-5 text-slate-600 dark:text-slate-300">
                    {item.description}
                  </p>
                </div>
              );
            }

            return (
              <div
                key={index}
                className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white/80 px-2.5 py-2 dark:border-white/10 dark:bg-white/5"
              >
                {number}
                <span>{item.title}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
