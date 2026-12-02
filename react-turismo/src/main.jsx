// Punto de entrada: dibuja la aplicación (App.jsx) dentro del <div id="root"> de index.html
// y carga los estilos generales (colores, botones, barra superior) de estilos/styles.css.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// CASCADA: los estilos GENERALES se cargan PRIMERO y los de cada pantalla (que App trae al importar sus páginas)
// DESPUÉS. Así, ante dos reglas del mismo peso (p. ej. .btn y .em-btn-crear), gana la más específica de la
// pantalla. No mover este import debajo de App: los estilos generales volverían a pisar a los de cada pantalla.
import './estilos/styles.css';
import App from './App';
import { sinCorrectores } from './servicios/sinCorrectores.js';

// Antes de dibujar: que las extensiones de corrección no modifiquen los formularios
sinCorrectores(document.getElementById('root'));

createRoot(document.getElementById('root')).render(<StrictMode><App /></StrictMode>);