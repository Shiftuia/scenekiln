import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App.js";
import "./index.css";

const container = document.getElementById("root");
if (!container) throw new Error("#root element missing from index.html");

// The app is served under /app (Express static mount) but must also be
// reachable via the legacy redirect targets — see server.ts. basename keeps
// react-router's internal paths relative to /app so links/back-forward work
// no matter which URL the browser actually landed on first.
ReactDOM.createRoot(container).render(
  <React.StrictMode>
    <BrowserRouter basename="/app">
      <App />
    </BrowserRouter>
  </React.StrictMode>,
);
