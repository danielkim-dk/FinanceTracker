"use client";

import { useEffect, useRef, useState } from "react";
import styles from "./hailey-cat.module.css";

type MascotMessage = { text: string; heart?: boolean };
type Mascot = {
  animal: "cat" | "puppy";
  messages: readonly [MascotMessage, ...MascotMessage[]];
};

const mascotsByUid: Readonly<Partial<Record<string, Mascot>>> = {
  "c30184c1-2d99-44ed-a6cd-5f01102a2ac3": {
    animal: "cat",
    messages: [{ text: "Hi Hailey" }, { text: "I love you", heart: true }],
  },
  "edca5706-5a8a-4ec1-b081-2c50794c5032": {
    animal: "puppy",
    messages: [{ text: "Hi Leah!" }, { text: "Merry Christmas", heart: true }],
  },
};

export function HaileyCat({ uid }: { uid: string }) {
  const mascot = mascotsByUid[uid];
  const animal = mascot?.animal ?? "cat";
  const messages = mascot?.messages;
  const [visibleMessage, setVisibleMessage] = useState(0);
  const figure = useRef<HTMLSpanElement>(null);
  const winkEye = useRef<HTMLSpanElement>(null);
  const activeAnimations = useRef<Animation[]>([]);

  useEffect(() => {
    if (!messages || messages.length < 2) return;
    const interval = window.setInterval(
      () => setVisibleMessage((index) => (index + 1) % messages.length),
      3000,
    );
    return () => window.clearInterval(interval);
  }, [messages]);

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
    <div className={styles.cat} data-slot="hailey-cat" data-mascot={animal}>
      {messages && (
        <div
          className={styles.bubble}
          role="img"
          aria-label={`The ${animal} says ${messages.map(({ text }) => text).join(" and ")}`}
        >
          {messages.map(({ text, heart }, index) => (
            <span key={index} data-visible={visibleMessage === index}>
              {text}
              {heart && <> <span className={styles.heart}>♥︎</span></>}
            </span>
          ))}
        </div>
      )}
      <button
        type="button"
        className={styles.button}
        aria-label={`Make the ${animal} wiggle and wink`}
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
