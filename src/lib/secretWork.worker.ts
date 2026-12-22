import { DirectSecretWork } from "./secretWork";
import { serveSecretWork } from "./secretWorkPort";

serveSecretWork(self, new DirectSecretWork());
