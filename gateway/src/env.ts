import path from 'path';
import dotenv from 'dotenv';

// Load <repo>/.env if present (path works from src/ under tsx and dist/ after tsc).
// Import this module first so later modules see the loaded environment.
// Variables already set in the process environment take precedence.
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
