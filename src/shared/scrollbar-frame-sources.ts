import css from "../styles/scrollbar.css?raw";
import reveal from "./scrollbar-reveal.js?raw";
import { setScrollbarSources } from "./scrollbar-frame";

setScrollbarSources(css, reveal);
