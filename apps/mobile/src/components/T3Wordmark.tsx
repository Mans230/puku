import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

/**
 * Puku: the app icon's face stands in for upstream's T3
 * wordmark. The file and component keep upstream's name so merges stay cheap.
 */
const UPCOMPUTER_MARK_PATH =
  "M12 .5a9 9 0 0 1 0 18H9.7a1.5 1.5 0 0 0-1.5 1.5V20.9a2.6 2.6 0 0 1-5.2 0V9.5A9 9 0 0 1 12 .5ZM8.2 7.8a1.2 1.2 0 0 1 2.4 0v3a1.2 1.2 0 0 1 -2.4 0ZM13.4 7.8a1.2 1.2 0 0 1 2.4 0v3a1.2 1.2 0 0 1 -2.4 0Z";

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg accessibilityLabel="Puku" height={props.height} width={props.height} viewBox="0 0 24 24">
      <ThemedPath
        d={UPCOMPUTER_MARK_PATH}
        fillRule="evenodd"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
