import { createContext, useContext } from 'react';

export type CspAmortizationContribution = {
  paidMonth: string;
  paidAmount: number;
  monthlyAmount: number;
  startMonth: string;
  endMonth: string;
  remainingMonths: number;
};

export type CspAudit = {
  average: number;
  deviation: number;
  flag: '5-more' | '10-more' | '5-less' | '10-less' | null;
  contributions?: CspAmortizationContribution[];
};

export const CspAuditsContext = createContext<Record<string, CspAudit>>({});

export function useCspAudits() {
  return useContext(CspAuditsContext);
}
