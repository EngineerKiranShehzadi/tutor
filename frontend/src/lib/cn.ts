import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

// Build the cn value.
export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));
