import styles from "./christmas-garland.module.css";

const edges = ["top", "bottom"] as const;
const bulbs = Array.from({ length: 24 }, (_, index) => index);

export function ChristmasGarland() {
  return edges.map((edge) => (
    <div key={edge} className={styles.garland} data-edge={edge} aria-hidden="true">
      {bulbs.map((index) => (
        <span key={index} className={styles.bulb} />
      ))}
    </div>
  ));
}
