import type { ComponentProps } from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

const buttonVariants = cva('ui-button inline-flex items-center justify-center gap-2', {
  variants: { variant: { default: '', primary: 'primary', destructive: 'danger' } },
  defaultVariants: { variant: 'default' },
})

export function Button({className, variant, asChild, ...props}: ComponentProps<'button'>
  & VariantProps<typeof buttonVariants> & {asChild?: boolean}) {
  const Component = asChild ? Slot : 'button'
  return <Component className={twMerge(clsx(buttonVariants({variant}),className))} {...props}/>
}
