import { Body, Container, Head, Hr, Html, Preview, Section, Text } from '@react-email/components';
import * as React from 'react';

interface SignCodeEmailProps {
  code: string;
  title: string;
  expiresInMinutes: number;
}

/** The code a party types to sign a contract. Portuguese: contracts are written and signed in pt-BR. */
export function SignCodeEmail({ code, title, expiresInMinutes }: SignCodeEmailProps) {
  return (
    <Html>
      <Head />
      <Preview>Seu código para assinar o contrato: {code}</Preview>
      <Body style={body}>
        <Container style={container}>
          <Section style={section}>
            <Text style={brand}>blklight</Text>
            <Text style={text}>Use este código para assinar "{title}":</Text>
            <Text style={codeStyle}>{code}</Text>
            <Hr style={hr} />
            <Text style={small}>
              O código vale por {expiresInMinutes} minutos. Se você não pediu para assinar este contrato, ignore este e-mail.
            </Text>
          </Section>
        </Container>
      </Body>
    </Html>
  );
}

const body: React.CSSProperties = { backgroundColor: '#f6f6f6', fontFamily: 'ui-monospace, Menlo, monospace' };
const container: React.CSSProperties = { margin: '0 auto', padding: '32px 16px', maxWidth: '480px' };
const section: React.CSSProperties = { backgroundColor: '#ffffff', border: '1px solid #1f1f1f', padding: '24px' };
const brand: React.CSSProperties = { fontSize: '18px', fontWeight: 700, margin: '0 0 16px' };
const text: React.CSSProperties = { fontSize: '14px', lineHeight: '22px', color: '#1f1f1f' };
const codeStyle: React.CSSProperties = { fontSize: '32px', fontWeight: 700, letterSpacing: '8px', margin: '16px 0' };
const hr: React.CSSProperties = { borderColor: '#d4d4d4', margin: '16px 0' };
const small: React.CSSProperties = { fontSize: '12px', lineHeight: '18px', color: '#666666' };
