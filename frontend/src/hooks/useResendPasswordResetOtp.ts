import { useMutation, ApolloError } from '@apollo/client';
import { RESEND_PASSWORD_RESET_OTP_MUTATION } from '@/graphql/auth.mutations';

// Extract a readable message from the GraphQL error.
const getGraphQLErrorMessage = (error: ApolloError): string => {
  if (error.graphQLErrors.length > 0) return error.graphQLErrors[0].message;
  if (error.networkError) return 'Network error. Please check your connection.';
  return error.message;
};

// Provide resend password reset OTP for the calling component.
export const useResendPasswordResetOtp = () => {
  const [mutate, { loading }] = useMutation(RESEND_PASSWORD_RESET_OTP_MUTATION);

  // Run the mutation and return its result.
  const mutateAsync = async (email: string) => {
    const result = await mutate({ variables: { input: { email } } });
    return result.data?.resendPasswordResetOtp;
  };

  return { mutateAsync, isLoading: loading, getErrorMessage: getGraphQLErrorMessage };
};
