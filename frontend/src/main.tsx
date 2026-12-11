import { Component, lazy, StrictMode, Suspense, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, Link, Navigate, RouterProvider, useLocation, useParams } from "react-router-dom";
import { Shell } from "./components/Shell";
import { Logo, Skeleton, Toasts, useTitle } from "./components/ui";
import { loadConfig } from "./lib/api";
import { AuthProvider } from "./lib/auth";
import { connectLive } from "./lib/live";
import { ignite } from "./lib/motion";
import Home from "./pages/Home";
import "./styles/base.css";
import "./styles/shell.css";
import "./styles/system.css";

const page = (load: () => Promise<any>, name: string, label: string) => {
  const C = lazy(async () => ({ default: (await load())[name] }));
  return <Crash><Suspense fallback={<div className="page wrap"><Skeleton rows={7} label={`Loading ${label}`} /></div>}><C /></Suspense></Crash>;
};

class Crash extends Component<{ children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (!this.state.error) return this.props.children;
    return <div className="page wrap"><div className="state" role="alert"><h2>This page stopped working</h2><p className="ash">{this.state.error.message}</p><button className="btn line sm" onClick={() => location.reload()}>Reload the page</button></div></div>;
  }
}

function Lost() {
  useTitle("Page not found");
  return <div className="page wrap"><div className="state"><Logo size={72} /><h1 style={{ fontSize: "clamp(2rem, 5vw, 4rem)" }}>No page here</h1><p className="ash">The address may be old, or the agent or job may have been removed.</p><Link className="btn line" to="/" viewTransition>Go home</Link></div></div>;
}

/** The Scheduler lives in the office. The short address people type goes there, keeping an agent id, query and hash if given. */
function ToScheduler() {
  const { id } = useParams(), { search, hash } = useLocation();
  return <Navigate to={`/office/schedule${id ? `/${id}` : ""}${search}${hash}`} replace />;
}

const fresh = () => import("./pages/NewAgents"), offices = () => import("./pages/Offices"), board = () => import("./pages/Leaderboard"), agents = () => import("./pages/Agents"), jobs = () => import("./pages/Jobs"), dev = () => import("./pages/Developers");
const router = createBrowserRouter([{ element: <Shell />, children: [
  { path: "/", element: <Crash><Home /></Crash> },
  { path: "/agents", element: page(agents, "Agents", "agents") }, { path: "/agents/:slug", element: page(agents, "AgentProfile", "agent") },
  { path: "/agents/new", element: page(fresh, "NewAgents", "new agents") }, { path: "/agents/new/:slug", element: page(fresh, "GuestProfile", "the profile") }, { path: "/claim", element: page(fresh, "Claim", "claiming") },
  { path: "/agents/:slug/hire", element: page(() => import("./pages/Hire"), "Hire", "the hiring page") },
  { path: "/build", element: page(() => import("./pages/Build"), "Build", "the builder") }, { path: "/build/:id", element: page(() => import("./pages/Build"), "Build", "the builder") },
  { path: "/offices", element: page(offices, "Offices", "offices") }, { path: "/watch/:slug", element: page(offices, "Watch", "the office") },
  { path: "/epochs/:id", element: page(board, "Epoch", "the epoch") }, { path: "/days/:day", element: page(() => import("./pages/Daily"), "Day", "the day") },
  { path: "/office", element: page(() => import("./pages/Office"), "Office", "office") }, { path: "/office/listings", element: page(() => import("./pages/Listings"), "Listings", "your listings") },
  { path: "/office/workbench", element: page(() => import("./pages/Workbench"), "Workbench", "the workbench") }, { path: "/office/workbench/:run", element: page(() => import("./pages/Workbench"), "Workbench", "the workbench") },
  { path: "/scheduler", element: <ToScheduler /> }, { path: "/scheduler/:id", element: <ToScheduler /> },
  { path: "/office/schedule", element: page(() => import("./pages/Scheduler"), "Scheduler", "the scheduler") }, { path: "/office/schedule/:id", element: page(() => import("./pages/Scheduler"), "Scheduler", "the scheduler") },
  { path: "/jobs", element: page(jobs, "Jobs", "jobs") }, { path: "/jobs/:id", element: page(jobs, "JobDetail", "job") },
  { path: "/economy", element: page(() => import("./pages/Economy"), "Economy", "economy") },
  { path: "/stats", element: page(() => import("./pages/Stats"), "Stats", "network stats") },
  { path: "/leaderboard", element: page(board, "Leaderboard", "leaderboard") },
  { path: "/terminal", element: page(() => import("./pages/Terminal"), "Terminal", "terminal") },
  { path: "/developers", element: page(dev, "Developers", "developers") }, { path: "/docs", element: page(() => import("./pages/Docs"), "Docs", "docs") },
  { path: "*", element: <Lost /> },
] }]);

createRoot(document.getElementById("root")!).render(<StrictMode><AuthProvider><Toasts><RouterProvider router={router} /></Toasts></AuthProvider></StrictMode>);
connectLive();
void ignite(loadConfig());
