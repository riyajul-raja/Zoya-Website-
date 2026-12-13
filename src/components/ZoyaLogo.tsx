import React from 'react';

export const OFFICIAL_ZOYA_LOGO_SRC =
  '/assets/aistudio/file_00000000ad90820abfc4c8efc87b76f1_d848dfc1.png';

export type ZoyaLogoSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

interface ZoyaLogoProps {
  size?: ZoyaLogoSize;
  showText?: boolean;
  className?: string;
  imgClassName?: string;
}

export const ZoyaLogo: React.FC<ZoyaLogoProps> = ({
  size = 'md',
  showText = true,
  className = '',
  imgClassName = '',
}) => {
  const sizeMap: Record<
    ZoyaLogoSize,
    { dimension: number; boxClass: string; textClass: string }
  > = {
    xs: {
      dimension: 28,
      boxClass: 'w-7 h-7',
      textClass: 'text-sm font-bold',
    },
    sm: {
      dimension: 36,
      boxClass: 'w-8 h-8 sm:w-9 sm:h-9',
      textClass: 'text-[clamp(0.8125rem,3.4vw,1rem)] font-bold',
    },
    md: {
      dimension: 42,
      boxClass: 'w-8 h-8 min-[375px]:w-9 min-[375px]:h-9 sm:w-[42px] sm:h-[42px]',
      textClass: 'text-[clamp(0.875rem,3.6vw,1.125rem)] font-bold',
    },
    lg: {
      dimension: 88,
      boxClass: 'w-16 h-16 min-[375px]:w-20 min-[375px]:h-20 sm:w-24 sm:h-24',
      textClass: 'text-2xl font-bold',
    },
    xl: {
      dimension: 112,
      boxClass: 'w-20 h-20 min-[375px]:w-24 min-[375px]:h-24 sm:w-28 sm:h-28',
      textClass: 'text-3xl font-bold',
    },
  };

  const current = sizeMap[size];

  return (
    <div className={`inline-flex items-center gap-2 sm:gap-2.5 min-w-0 max-w-full ${className}`}>
      <div
        className={`relative flex items-center justify-center shrink-0 aspect-square ${current.boxClass}`}
      >
        <img
          src={OFFICIAL_ZOYA_LOGO_SRC}
          alt="Zoya Voice Assistant Logo"
          width={current.dimension}
          height={current.dimension}
          decoding="async"
          draggable={false}
          className={`w-full h-full object-contain select-none pointer-events-none ${imgClassName}`}
        />
      </div>

      {showText && (
        <span className="inline-flex flex-col leading-tight text-left min-w-0">
          <span className={`tracking-tight text-zinc-900 truncate sm:whitespace-nowrap ${current.textClass}`}>
            Zoya Voice Assistant
          </span>
          <span className="text-[10px] sm:text-[11px] font-semibold text-pink-600 tracking-wide whitespace-nowrap">
            Zoya AI
          </span>
        </span>
      )}
    </div>
  );
};
