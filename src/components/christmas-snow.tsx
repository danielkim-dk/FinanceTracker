"use client";

import { useState } from "react";
import { Snowflake, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import styles from "./christmas-snow.module.css";

const flakePositions = [
  3, 7, 12, 16, 21, 25, 30, 34, 39, 43, 48, 52, 57, 61, 66, 70, 75, 79, 84,
  88, 93, 97,
];

export function ChristmasSnow() {
  const [isSnowing, setIsSnowing] = useState(true);
  const label = isSnowing ? "Stop snowfall" : "Start snowfall";
  const Icon = isSnowing ? X : Snowflake;

  return (
    <>
      {isSnowing && (
        <div className={styles.snow} aria-hidden="true" data-slot="christmas-snow">
          {flakePositions.map((position, index) => (
            <span
              key={position}
              className={styles.flake}
              style={{
                left: `${position}%`,
                animationDuration: `${17 + (index % 4) * 3}s`,
                animationDelay: `-${(index * 7 + 5) % 24}s`,
              }}
            />
          ))}
        </div>
      )}
      <Button
        type="button"
        className={styles.toggleButton}
        size="icon-lg"
        variant="outline"
        aria-label={label}
        title={label}
        onClick={() => setIsSnowing((active) => !active)}
      >
        <Icon aria-hidden="true" />
      </Button>
    </>
  );
}
