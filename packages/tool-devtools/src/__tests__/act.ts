import * as React from "react";
import * as TestUtils from "react-dom/test-utils";

/** React 18.0 to 18.2 have `act` only in react-dom's test utils. */
export const act = React.act ?? TestUtils.act;
