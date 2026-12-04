"use client";

import { useEffect, useRef, useState } from "react";
import styles from "./hailey-cat.module.css";

export function HaileyCat() {
  const [showLove, setShowLove] = useState(false);
  const figure = useRef<HTMLSpanElement>(null);
  const winkEye = useRef<HTMLSpanElement>(null);
  const activeAnimations = useRef<Animation[]>([]);

  useEffect(() => {
    const interval = window.setInterval(() => setShowLove((visible) => !visible), 3000);
    return () => window.clearInterval(interval);
  }, []);

  function wiggleAndWink() {
    if (!figure.current || !winkEye.current) return;

    activeAnimations.current.forEach((animation) => animation.cancel());
    const duration = 460;
    const wink = winkEye.current.animate(
      [
        { opacity: 0, offset: 0 },
        { opacity: 1, offset: 0.1 },
        { opacity: 1, offset: 0.78 },
        { opacity: 0, offset: 1 },
      ],
      { duration },
    );
    activeAnimations.current = [wink];

    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const wiggle = figure.current.animate(
        [
          { rotate: "0deg" },
          { rotate: "-9deg" },
          { rotate: "7deg" },
          { rotate: "-4deg" },
          { rotate: "0deg" },
        ],
        { duration, easing: "ease-in-out" },
      );
      activeAnimations.current.push(wiggle);
    }
  }

  return (
    <div className={styles.cat} data-slot="hailey-cat">
      <div className={styles.bubble} role="img" aria-label="The cat says Hi Hailey and I love you">
        <span data-visible={!showLove}>Hi Hailey</span>
        <span data-visible={showLove}>
          I love you <span className={styles.heart}>♥︎</span>
        </span>
      </div>
      <button
        type="button"
        className={styles.button}
        aria-label="Make the cat wiggle and wink"
        onClick={wiggleAndWink}
      >
        <span className={styles.figure} ref={figure} aria-hidden="true">
          <span className={styles.art} />
          <span className={styles.winkEye} ref={winkEye} />
        </span>
      </button>
    </div>
  );
}
