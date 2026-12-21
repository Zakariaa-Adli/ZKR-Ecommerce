import Image from 'next/image';
import { cn } from '@/lib/utils';

type ZkrMarkProps = {
  size?: number;
  className?: string;
  priority?: boolean;
};

export function ZkrMark({ size = 28, className, priority = false }: ZkrMarkProps) {
  return (
    <span className={cn('relative inline-flex shrink-0 items-center justify-center', className)}>
      <Image
        src="/brand/zkr-mark-light.png"
        alt="ZKR Store"
        width={size}
        height={size}
        priority={priority}
        className="object-contain dark:hidden"
      />
      <Image
        src="/brand/zkr-mark-dark.png"
        alt="ZKR Store"
        width={size}
        height={size}
        priority={priority}
        className="hidden object-contain dark:block"
      />
    </span>
  );
}
