import checkout from '../../examples/checkout.yaml';
import hardened from '../../examples/checkout-hardened.yaml';
import fanout from '../../examples/read-fanout.yaml';
import llm from '../../examples/llm-gateway.yaml';

export const EXAMPLES: { id: string; label: string; yaml: string }[] = [
  { id: 'checkout', label: 'Checkout (fragile)', yaml: checkout },
  { id: 'hardened', label: 'Checkout (hardened)', yaml: hardened },
  { id: 'llm', label: 'LLM gateway', yaml: llm },
  { id: 'fanout', label: 'Read fan-out', yaml: fanout },
];
