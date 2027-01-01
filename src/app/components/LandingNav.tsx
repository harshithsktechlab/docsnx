"use client";

import React, { useState, useEffect } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { Button } from '@/components/ui/button';
import { Menu, X } from 'lucide-react';
import { useTheme } from 'next-themes';
import { FontSizeToggle } from '@/components/FontSizeToggle';
import { APP_MARK, APP_NAME } from '@/lib/brand';
import BrandWordmark from '@/app/components/BrandWordmark';

export default function LandingNav() {
  const [scrolled, setScrolled] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  // `resolvedTheme`, not `theme`: with enableSystem a visitor who never picked a
  // theme has theme === 'system', which fell to the light branch and rendered an
  // inverted toggle label on a dark page.
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    const handleScroll = () => {
      setScrolled(window.scrollY > 50);
    };
    window.addEventListener('scroll', handleScroll);
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  return (
    <nav
      style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}
      className={`fixed inset-x-0 top-0 z-50 w-full border-b transition-all duration-300 ${scrolled ? 'border-border bg-background/80 shadow-sm backdrop-blur-glass' : 'border-transparent bg-transparent'}`}
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex h-20 items-center justify-between">
          <div className="flex items-center gap-3">
            {/* Neither the mark nor the wordmark depends on the theme any
                more, so the brand no longer waits for `mounted` — it is in
                the server HTML and there is no blank corner on first paint. */}
            <Link href="/" className="flex min-w-0 items-center gap-2">
              <Image
                src={APP_MARK}
                unoptimized
                alt={APP_NAME}
                width={40}
                height={40}
                className="size-10 shrink-0 rounded-lg border border-border/50 bg-background/50 object-contain p-0.5 shadow-sm md:w-auto md:max-w-28"
              />
              <BrandWordmark className="whitespace-nowrap text-2xl font-black tracking-tight" />
            </Link>
          </div>

          <div className="hidden items-center gap-8 md:flex">
            <Link href="#features" className="text-sm font-medium text-muted-foreground transition-colors hover:text-foreground">Features</Link>
            <Link href="#security" className="text-sm font-medium text-muted-foreground transition-colors hover:text-foreground">Security</Link>
            <Link href="#pricing" className="text-sm font-medium text-muted-foreground transition-colors hover:text-foreground">Pricing</Link>

            <div className="ml-4 flex items-center gap-4 border-l border-border/50 pl-4">
              <Link href="/login" className="whitespace-nowrap text-sm font-bold text-foreground transition-colors hover:text-primary">
                Log in
              </Link>
              <Link href="/register" className="rounded-full bg-primary px-5 py-2.5 text-sm font-bold text-primary-foreground shadow-glow transition-all hover:scale-105 hover:bg-primary/90 hover:shadow-none active:scale-95">
                Get Started
              </Link>
              {/* Controls */}
              {mounted && (
                <div className="flex items-center gap-3">
                  <FontSizeToggle />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={resolvedTheme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
                    onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}
                    className="size-9 rounded-full bg-muted/50 p-2 text-muted-foreground transition-colors hover:text-foreground"
                  >
                    {resolvedTheme === 'dark' ? '☀️' : '🌙'}
                  </Button>
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-4 md:hidden">
            <Link href="/login" className="whitespace-nowrap text-sm font-bold text-foreground transition-colors hover:text-primary">
              Log in
            </Link>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={mobileMenuOpen ? 'Close menu' : 'Open menu'}
              aria-expanded={mobileMenuOpen}
              aria-controls="landing-mobile-menu"
              onClick={() => setMobileMenuOpen(open => !open)}
              className="size-10 p-2 text-foreground"
            >
              {mobileMenuOpen ? <X size={24} /> : <Menu size={24} />}
            </Button>
          </div>
        </div>
      </div>

      {/* Mobile Menu */}
      {mobileMenuOpen && (
        <div
          id="landing-mobile-menu"
          style={{ top: 'calc(5rem + env(safe-area-inset-top, 0px))' }}
          className="absolute left-0 flex w-full flex-col gap-4 border-t border-border bg-background/95 p-4 shadow-xl backdrop-blur-glass md:hidden"
        >
          <Link href="#features" onClick={() => setMobileMenuOpen(false)} className="rounded-md p-3 text-base font-medium text-foreground transition-colors hover:bg-muted/50">Features</Link>
          <Link href="#security" onClick={() => setMobileMenuOpen(false)} className="rounded-md p-3 text-base font-medium text-foreground transition-colors hover:bg-muted/50">Security</Link>
          <Link href="#pricing" onClick={() => setMobileMenuOpen(false)} className="rounded-md p-3 text-base font-medium text-foreground transition-colors hover:bg-muted/50">Pricing</Link>

          <div className="mt-2 flex flex-col gap-3 border-t border-border/50 pt-4">
            <Link href="/register" onClick={() => setMobileMenuOpen(false)} className="rounded-full bg-primary px-5 py-3 text-center text-base font-bold text-primary-foreground shadow-lg transition-all hover:bg-primary/90 active:scale-95">
              Get Started
            </Link>
          </div>
          {mounted && (
            <div className="mt-2 flex flex-col gap-3 border-t border-border/50 pb-2 pt-4">
              <div className="flex justify-center">
                <FontSizeToggle />
              </div>
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setTheme(resolvedTheme === 'dark' ? 'light' : 'dark');
                }}
                className="h-auto w-full rounded-full bg-muted/50 p-3 text-base font-normal text-foreground"
              >
                {resolvedTheme === 'dark' ? '☀️ Switch to Light Mode' : '🌙 Switch to Dark Mode'}
              </Button>
            </div>
          )}
        </div>
      )}
    </nav>
  );
}
